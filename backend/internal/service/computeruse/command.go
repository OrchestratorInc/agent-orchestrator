package computeruse

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"unicode"
)

type WindowGeometry struct {
	X      int `json:"x,omitempty"`
	Y      int `json:"y,omitempty"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type WindowBinding struct {
	PID      int            `json:"pid"`
	WindowID int64          `json:"windowId"`
	App      string         `json:"app,omitempty"`
	Title    string         `json:"title,omitempty"`
	Geometry WindowGeometry `json:"geometry"`
}

type Command struct {
	ID           string   `json:"id"`
	Action       string   `json:"action"`
	X            *int     `json:"x,omitempty"`
	Y            *int     `json:"y,omitempty"`
	ToX          *int     `json:"toX,omitempty"`
	ToY          *int     `json:"toY,omitempty"`
	ElementToken string   `json:"elementToken,omitempty"`
	Text         string   `json:"text,omitempty"`
	Keys         []string `json:"keys,omitempty"`
	DX           int      `json:"dx,omitempty"`
	DY           int      `json:"dy,omitempty"`
	App          string   `json:"app,omitempty"`
	WaitMS       int      `json:"waitMs,omitempty"`
	Message      string   `json:"message,omitempty"`
	Revision     int64    `json:"revision"`
	PID          int      `json:"pid,omitempty"`
	WindowID     int64    `json:"windowId,omitempty"`
	Source       string   `json:"source,omitempty"`
}

const (
	maxTypeChars   = 500
	maxScrollDelta = 5000
	maxWaitMS      = 5000
)

var allowedCommandActions = map[string]bool{
	"click":        true,
	"double_click": true,
	"right_click":  true,
	"type":         true,
	"press":        true,
	"scroll":       true,
	"drag":         true,
	"open":         true,
	"wait":         true,
	"done":         true,
	"refuse":       true,
}

var allowedKeyTokens = map[string]bool{
	"cmd": true, "command": true, "meta": true, "super": true,
	"ctrl": true, "control": true, "alt": true, "option": true, "shift": true,
	"enter": true, "return": true, "tab": true, "escape": true, "esc": true,
	"space": true, "backspace": true, "delete": true, "forwarddelete": true,
	"up": true, "down": true, "left": true, "right": true,
	"home": true, "end": true, "pageup": true, "pagedown": true,
	"f1": true, "f2": true, "f3": true, "f4": true, "f5": true, "f6": true,
	"f7": true, "f8": true, "f9": true, "f10": true, "f11": true, "f12": true,
	"=": true, "-": true, "+": true, "[": true, "]": true, "/": true, ".": true, ",": true,
}

var safeAppPattern = regexp.MustCompile(`^[\w .'&+~/-]{1,80}$`)

func newCommandID() string {
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	return "cmd_" + hex.EncodeToString(buf)
}

func intPtr(v int) *int { return &v }

func normalizeKeyToken(raw string) (string, bool) {
	k := strings.ToLower(strings.TrimSpace(raw))
	switch k {
	case "command", "meta", "super":
		return "cmd", true
	case "ctrl":
		return "control", true
	case "option":
		return "alt", true
	case "esc":
		return "escape", true
	case "return":
		return "enter", true
	}
	if allowedKeyTokens[k] {
		return k, true
	}
	if len(k) == 1 {
		r := rune(k[0])
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			return k, true
		}
	}
	return "", false
}

func ValidateCommand(cmd *Command, geom WindowGeometry) error {
	cmd.Action = strings.ToLower(strings.TrimSpace(cmd.Action))
	if !allowedCommandActions[cmd.Action] {
		return fmt.Errorf("disallowed action %q", cmd.Action)
	}
	if cmd.ID == "" {
		cmd.ID = newCommandID()
	}
	checkPoint := func(x, y *int, name string) error {
		if x == nil || y == nil {
			return fmt.Errorf("%s requires x and y coordinates", name)
		}
		if *x < 0 || *y < 0 {
			return fmt.Errorf("%s coordinates (%d,%d) must be non-negative", name, *x, *y)
		}
		if geom.Width > 0 && *x >= geom.Width {
			return fmt.Errorf("%s x=%d out of window width %d", name, *x, geom.Width)
		}
		if geom.Height > 0 && *y >= geom.Height {
			return fmt.Errorf("%s y=%d out of window height %d", name, *y, geom.Height)
		}
		return nil
	}

	switch cmd.Action {
	case "click", "double_click", "right_click":
		if strings.TrimSpace(cmd.ElementToken) == "" {
			if err := checkPoint(cmd.X, cmd.Y, cmd.Action); err != nil {
				return err
			}
		}
	case "drag":
		if err := checkPoint(cmd.X, cmd.Y, "drag start"); err != nil {
			return err
		}
		if err := checkPoint(cmd.ToX, cmd.ToY, "drag end"); err != nil {
			return err
		}
	case "scroll":
		if cmd.X != nil || cmd.Y != nil {
			if err := checkPoint(cmd.X, cmd.Y, "scroll"); err != nil {
				return err
			}
		}
		if cmd.DX == 0 && cmd.DY == 0 {
			return fmt.Errorf("scroll requires non-zero dx or dy")
		}
		if cmd.DX < -maxScrollDelta || cmd.DX > maxScrollDelta || cmd.DY < -maxScrollDelta || cmd.DY > maxScrollDelta {
			return fmt.Errorf("scroll delta out of bounds")
		}
	case "type":
		if cmd.Text == "" {
			return fmt.Errorf("type requires non-empty text")
		}
		if len(cmd.Text) > maxTypeChars {
			return fmt.Errorf("type text exceeds %d characters", maxTypeChars)
		}
		for _, r := range cmd.Text {
			if r != '\t' && r != '\n' && !unicode.IsPrint(r) {
				return fmt.Errorf("type text contains non-printable character")
			}
		}
		if cmd.X != nil || cmd.Y != nil {
			if err := checkPoint(cmd.X, cmd.Y, "type"); err != nil {
				return err
			}
		}
	case "press":
		if len(cmd.Keys) == 0 || len(cmd.Keys) > 5 {
			return fmt.Errorf("press requires 1 to 5 keys")
		}
		normalized := make([]string, 0, len(cmd.Keys))
		for _, k := range cmd.Keys {
			nk, ok := normalizeKeyToken(k)
			if !ok {
				return fmt.Errorf("disallowed key %q", k)
			}
			normalized = append(normalized, nk)
		}
		cmd.Keys = normalized
	case "open":
		cmd.App = strings.TrimSpace(cmd.App)
		if !safeAppPattern.MatchString(cmd.App) {
			return fmt.Errorf("invalid app name")
		}
	case "wait":
		if cmd.WaitMS <= 0 {
			cmd.WaitMS = 500
		}
		if cmd.WaitMS > maxWaitMS {
			cmd.WaitMS = maxWaitMS
		}
	case "done", "refuse":
		cmd.Message = strings.TrimSpace(cmd.Message)
	}
	return nil
}

// RedactedSummary describes a command for logs and timeline without typed text.
func (c Command) RedactedSummary() string {
	switch c.Action {
	case "click", "double_click", "right_click":
		if c.ElementToken != "" {
			return fmt.Sprintf("%s %s", c.Action, c.ElementToken)
		}
		if c.X != nil && c.Y != nil {
			return fmt.Sprintf("%s (%d,%d)", c.Action, *c.X, *c.Y)
		}
		return c.Action
	case "type":
		return fmt.Sprintf("type [%d chars]", len(c.Text))
	case "press":
		return "press " + strings.Join(c.Keys, "+")
	case "scroll":
		return fmt.Sprintf("scroll dx=%d dy=%d", c.DX, c.DY)
	case "drag":
		if c.X != nil && c.Y != nil && c.ToX != nil && c.ToY != nil {
			return fmt.Sprintf("drag (%d,%d)->(%d,%d)", *c.X, *c.Y, *c.ToX, *c.ToY)
		}
		return "drag"
	case "open":
		return "open " + c.App
	case "wait":
		return fmt.Sprintf("wait %dms", c.WaitMS)
	case "done", "refuse":
		if c.Message != "" {
			return c.Action + ": " + c.Message
		}
		return c.Action
	default:
		return c.Action
	}
}

var (
	credentialPattern = regexp.MustCompile(`(?i)\b(password|passcode|pin code|otp|2fa|two[- ]factor|secret key|api key|credit card|cvv|ssn|social security|sign in|log in|login)\b`)
	purchasePattern   = regexp.MustCompile(`(?i)\b(buy now|place order|complete purchase|checkout|confirm payment|pay \$|subscribe now|wire transfer|send money)\b`)
	deletionPattern   = regexp.MustCompile(`(?i)\b(delete permanently|empty trash|erase disk|factory reset|rm -rf|drop database|delete account|remove all)\b`)
	sendingPattern    = regexp.MustCompile(`(?i)\b(send email|send message|post tweet|publish post|submit form|send reply)\b`)
)

func CheckSafety(policy SafetyPolicy, goal string, cmd Command, treeSummary string) (blocked bool, category string, reason string) {
	if cmd.Action == "done" || cmd.Action == "refuse" || cmd.Action == "wait" {
		return false, "", ""
	}
	if policy.BlockCredentialEntry {
		if cmd.Action == "type" && (credentialPattern.MatchString(goal) || strings.Contains(strings.ToLower(treeSummary), "axsecuretextfield") || strings.Contains(strings.ToLower(treeSummary), "password")) {
			return true, "credential_entry", "blocked by safety policy: credential entry requires direct user input"
		}
	}
	if policy.BlockPurchases && purchasePattern.MatchString(goal) {
		return true, "purchase", "blocked by safety policy: purchases require explicit user confirmation"
	}
	if policy.BlockDeletion && (deletionPattern.MatchString(goal) || isDestructiveDeleteChord(cmd)) {
		return true, "deletion", "blocked by safety policy: destructive deletion is disabled"
	}
	if policy.BlockSending && sendingPattern.MatchString(goal) && (cmd.Action == "click" || cmd.Action == "press") {
		if cmd.Action == "press" && containsKey(cmd.Keys, "enter") {
			return true, "sending", "blocked by safety policy: sending messages/emails requires user confirmation"
		}
	}
	return false, "", ""
}

func isDestructiveDeleteChord(cmd Command) bool {
	if cmd.Action != "press" {
		return false
	}
	return (containsKey(cmd.Keys, "cmd") || containsKey(cmd.Keys, "control")) &&
		(containsKey(cmd.Keys, "backspace") || containsKey(cmd.Keys, "delete"))
}

func containsKey(keys []string, target string) bool {
	for _, k := range keys {
		if k == target {
			return true
		}
	}
	return false
}

// ParseCommandJSON parses a full JSON command response (Variant A baseline).
func ParseCommandJSON(raw string) (Command, error) {
	cleaned := stripCodeFences(raw)
	start := strings.IndexByte(cleaned, '{')
	end := strings.LastIndexByte(cleaned, '}')
	if start < 0 || end <= start {
		return Command{}, fmt.Errorf("no complete JSON command object found")
	}
	var cmd Command
	if err := json.Unmarshal([]byte(cleaned[start:end+1]), &cmd); err != nil {
		return Command{}, fmt.Errorf("invalid JSON command: %w", err)
	}
	if cmd.Action == "" {
		return Command{}, fmt.Errorf("command missing action field")
	}
	return cmd, nil
}

func stripCodeFences(raw string) string {
	s := strings.TrimSpace(raw)
	if !strings.HasPrefix(s, "```") {
		return s
	}
	if nl := strings.IndexByte(s, '\n'); nl >= 0 {
		s = s[nl+1:]
	}
	if idx := strings.LastIndex(s, "```"); idx >= 0 {
		s = s[:idx]
	}
	return strings.TrimSpace(s)
}

// ParseCommandLine parses one compact single-line command (Freefall-style).
func ParseCommandLine(line string) (Command, error) {
	s := strings.TrimSpace(line)
	if s == "" || strings.HasPrefix(s, "#") || strings.HasPrefix(s, "//") || strings.HasPrefix(s, "```") {
		return Command{}, fmt.Errorf("non-command line")
	}
	if strings.HasPrefix(s, "{") {
		return ParseCommandJSON(s)
	}
	verb, rest, _ := strings.Cut(s, " ")
	verb = strings.ToLower(strings.TrimSpace(verb))
	rest = strings.TrimSpace(rest)

	switch verb {
	case "click", "double_click", "right_click":
		parts := strings.Fields(rest)
		if len(parts) == 1 && strings.Contains(parts[0], ":") {
			return Command{Action: verb, ElementToken: parts[0]}, nil
		}
		if len(parts) < 2 {
			return Command{}, fmt.Errorf("%s requires x y", verb)
		}
		x, err1 := strconv.Atoi(parts[0])
		y, err2 := strconv.Atoi(parts[1])
		if err1 != nil || err2 != nil {
			return Command{}, fmt.Errorf("%s coordinates must be integers", verb)
		}
		return Command{Action: verb, X: intPtr(x), Y: intPtr(y)}, nil
	case "drag":
		parts := strings.Fields(rest)
		if len(parts) < 4 {
			return Command{}, fmt.Errorf("drag requires x1 y1 x2 y2")
		}
		x1, e1 := strconv.Atoi(parts[0])
		y1, e2 := strconv.Atoi(parts[1])
		x2, e3 := strconv.Atoi(parts[2])
		y2, e4 := strconv.Atoi(parts[3])
		if e1 != nil || e2 != nil || e3 != nil || e4 != nil {
			return Command{}, fmt.Errorf("drag coordinates must be integers")
		}
		return Command{Action: "drag", X: intPtr(x1), Y: intPtr(y1), ToX: intPtr(x2), ToY: intPtr(y2)}, nil
	case "scroll":
		parts := strings.Fields(rest)
		if len(parts) == 4 {
			x, e1 := strconv.Atoi(parts[0])
			y, e2 := strconv.Atoi(parts[1])
			dx, e3 := strconv.Atoi(parts[2])
			dy, e4 := strconv.Atoi(parts[3])
			if e1 != nil || e2 != nil || e3 != nil || e4 != nil {
				return Command{}, fmt.Errorf("scroll arguments must be integers")
			}
			return Command{Action: "scroll", X: intPtr(x), Y: intPtr(y), DX: dx, DY: dy}, nil
		}
		if len(parts) == 2 {
			dx, e1 := strconv.Atoi(parts[0])
			dy, e2 := strconv.Atoi(parts[1])
			if e1 != nil || e2 != nil {
				return Command{}, fmt.Errorf("scroll deltas must be integers")
			}
			return Command{Action: "scroll", DX: dx, DY: dy}, nil
		}
		return Command{}, fmt.Errorf("scroll requires 'x y dx dy' or 'dx dy'")
	case "press":
		if rest == "" {
			return Command{}, fmt.Errorf("press requires key chord")
		}
		rawKeys := strings.FieldsFunc(rest, func(r rune) bool { return r == '+' || r == ' ' })
		keys := make([]string, 0, len(rawKeys))
		for _, k := range rawKeys {
			if nk, ok := normalizeKeyToken(k); ok {
				keys = append(keys, nk)
			} else {
				return Command{}, fmt.Errorf("unknown key %q", k)
			}
		}
		return Command{Action: "press", Keys: keys}, nil
	case "type":
		text, err := unquoteCommandText(rest)
		if err != nil {
			return Command{}, err
		}
		return Command{Action: "type", Text: text}, nil
	case "open":
		app, err := unquoteCommandText(rest)
		if err != nil {
			app = strings.Trim(rest, `"'`)
		}
		if app == "" {
			return Command{}, fmt.Errorf("open requires app name")
		}
		return Command{Action: "open", App: app}, nil
	case "wait":
		ms, err := strconv.Atoi(rest)
		if err != nil {
			ms = 500
		}
		return Command{Action: "wait", WaitMS: ms}, nil
	case "done", "refuse":
		msg := rest
		if uq, err := unquoteCommandText(rest); err == nil {
			msg = uq
		}
		return Command{Action: verb, Message: msg}, nil
	default:
		return Command{}, fmt.Errorf("unknown command verb %q", verb)
	}
}

func unquoteCommandText(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", fmt.Errorf("empty text")
	}
	if strings.HasPrefix(s, `"`) && strings.HasSuffix(s, `"`) {
		if uq, err := strconv.Unquote(s); err == nil {
			return uq, nil
		}
	}
	if len(s) >= 2 && s[0] == '\'' && s[len(s)-1] == '\'' {
		return s[1 : len(s)-1], nil
	}
	return s, nil
}

// StreamingCommandParser incrementally consumes SSE text deltas and yields the
// first complete, validated command without executing partial fragments.
type StreamingCommandParser struct {
	geom      WindowGeometry
	buf       strings.Builder
	lineStart int
	jsonStart int
	jsonDepth int
	inString  bool
	escaped   bool
}

func NewStreamingCommandParser(geom WindowGeometry) *StreamingCommandParser {
	return &StreamingCommandParser{geom: geom, jsonStart: -1}
}

func (p *StreamingCommandParser) Push(delta string) (Command, bool, error) {
	if delta == "" {
		return Command{}, false, nil
	}
	baseOffset := p.buf.Len()
	p.buf.WriteString(delta)
	full := p.buf.String()

	// Check for a balanced JSON object as soon as its closing brace arrives.
	for i := baseOffset; i < len(full); i++ {
		ch := full[i]
		if p.jsonStart < 0 {
			if ch == '{' {
				p.jsonStart = i
				p.jsonDepth = 1
				p.inString = false
				p.escaped = false
			}
			continue
		}
		if p.inString {
			if p.escaped {
				p.escaped = false
			} else if ch == '\\' {
				p.escaped = true
			} else if ch == '"' {
				p.inString = false
			}
			continue
		}
		switch ch {
		case '"':
			p.inString = true
		case '{':
			p.jsonDepth++
		case '}':
			p.jsonDepth--
			if p.jsonDepth == 0 {
				candidate := full[p.jsonStart : i+1]
				p.jsonStart = -1
				if cmd, err := ParseCommandJSON(candidate); err == nil {
					if err := ValidateCommand(&cmd, p.geom); err == nil {
						return cmd, true, nil
					}
				}
			}
		}
	}

	// Check completed newline-delimited command lines (never partial lines).
	for {
		nl := strings.IndexByte(full[p.lineStart:], '\n')
		if nl < 0 {
			break
		}
		line := strings.TrimSpace(full[p.lineStart : p.lineStart+nl])
		p.lineStart += nl + 1
		if line == "" || strings.HasPrefix(line, "{") {
			continue
		}
		if cmd, err := ParseCommandLine(line); err == nil {
			if err := ValidateCommand(&cmd, p.geom); err == nil {
				return cmd, true, nil
			}
		}
	}
	return Command{}, false, nil
}

// Finalize inspects any remaining complete buffer once the stream ends cleanly.
func (p *StreamingCommandParser) Finalize() (Command, error) {
	full := strings.TrimSpace(p.buf.String())
	if full == "" {
		return Command{}, fmt.Errorf("empty model response")
	}
	if cmd, err := ParseCommandJSON(full); err == nil {
		if err := ValidateCommand(&cmd, p.geom); err != nil {
			return Command{}, err
		}
		return cmd, nil
	}
	for _, rawLine := range strings.Split(full, "\n") {
		if cmd, err := ParseCommandLine(rawLine); err == nil {
			if err := ValidateCommand(&cmd, p.geom); err == nil {
				return cmd, nil
			}
		}
	}
	return Command{}, fmt.Errorf("no valid command in model output")
}
