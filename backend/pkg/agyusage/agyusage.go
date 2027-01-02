// Package agyusage reads the plan limits that `agy --print /usage` reports and
// the plan that agy logs. The local daemon and Orchestrator Cloud share it.
package agyusage

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/pkg/usagelimit"
)

// Window is one quota window; a nil ResetsAt means agy gave no usable reset time.
type Window struct {
	ID              string
	Label           string
	UsedPercent     float64
	ResetsAt        *time.Time
	DurationMinutes int
	Scope           string
}

// Limits holds the windows; Incomplete means agy left out or misreported a meter.
type Limits struct {
	Windows    []Window
	Incomplete bool
}

// Response is the JSON answer of `agy --print`.
type Response struct {
	Status  string `json:"status"`
	Error   string `json:"error"`
	Command *struct {
		Name string `json:"name"`
		Data Data   `json:"data"`
	} `json:"command"`
}

// Data is the payload of the usage command.
type Data struct {
	Groups []group `json:"groups"`
}

type group struct {
	Name    string   `json:"name"`
	Buckets []bucket `json:"buckets"`
}

type bucket struct {
	ID                string           `json:"id"`
	Name              string           `json:"name"`
	Window            string           `json:"window"`
	RemainingFraction *float64         `json:"remaining_fraction"`
	ResetTime         usagelimit.Reset `json:"reset_time"`
	Disabled          bool             `json:"disabled"`
}

// Decode reads the whole output, or its last JSON line when agy printed prose first.
func Decode(raw []byte) (Response, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return Response{}, false
	}
	var resp Response
	if json.Unmarshal(trimmed, &resp) == nil && (resp.Status != "" || resp.Command != nil || resp.Error != "") {
		return resp, true
	}
	lines := bytes.Split(trimmed, []byte("\n"))
	for i := len(lines) - 1; i >= 0; i-- {
		line := bytes.TrimSpace(lines[i])
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var candidate Response
		if json.Unmarshal(line, &candidate) == nil && (candidate.Status != "" || candidate.Command != nil || candidate.Error != "") {
			return candidate, true
		}
	}
	return Response{}, false
}

var hoursPattern = regexp.MustCompile(`^(\d+)h$`)

// Limits lists the windows group by group, shorter ones first.
func (d Data) Limits() Limits {
	var out Limits
	multiGroup := len(d.Groups) > 1
	for _, group := range d.Groups {
		scope := groupPrefix(group.Name)
		prefix := ""
		if multiGroup {
			prefix = scope
		}
		groupWindows := make([]Window, 0, len(group.Buckets))
		for _, bucket := range group.Buckets {
			if bucket.Disabled {
				continue
			}
			if bucket.RemainingFraction == nil || bucket.ResetTime.Invalid {
				out.Incomplete = true
				continue
			}
			rem := *bucket.RemainingFraction
			if math.IsNaN(rem) || math.IsInf(rem, 0) {
				out.Incomplete = true
				continue
			}
			if rem < 0 || rem > 1 {
				out.Incomplete = true
				rem = min(max(rem, 0), 1)
			}
			used := min(max((1-rem)*100, 0), 100)
			if rem == 1 {
				used = 0
			}
			shortLabel, durationMinutes := windowInfo(bucket.Window, bucket.Name)
			label := shortLabel
			if prefix != "" {
				label = prefix + " · " + shortLabel
			}
			id := strings.TrimSpace(bucket.ID)
			if id == "" {
				key := strings.TrimSpace(bucket.Window)
				if key == "" {
					key = shortLabel
				}
				if prefix != "" {
					id = prefix + ":" + key
				} else {
					id = key
				}
			}
			window := Window{
				ID:              id,
				Label:           label,
				UsedPercent:     used,
				DurationMinutes: durationMinutes,
				Scope:           scope,
			}
			if at := bucket.ResetTime.At; at != nil && at.Unix() > 0 {
				utc := at.UTC()
				window.ResetsAt = &utc
			}
			groupWindows = append(groupWindows, window)
		}
		sort.SliceStable(groupWindows, func(i, j int) bool {
			di, dj := groupWindows[i].DurationMinutes, groupWindows[j].DurationMinutes
			if di == dj {
				return false
			}
			if di == 0 {
				return false
			}
			if dj == 0 {
				return true
			}
			return di < dj
		})
		out.Windows = append(out.Windows, groupWindows...)
	}
	return out
}

func groupPrefix(name string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	if strings.HasSuffix(lower, " models") && len(trimmed) > len(" models") {
		return strings.TrimSpace(trimmed[:len(trimmed)-len(" models")])
	}
	return trimmed
}

func windowInfo(window, name string) (string, int) {
	w := strings.ToLower(strings.TrimSpace(window))
	switch w {
	case "5h":
		return "Session (5h)", 5 * 60
	case "weekly", "7d":
		return "Weekly", 7 * 24 * 60
	case "daily", "24h", "1d":
		return "Daily", 24 * 60
	}
	if match := hoursPattern.FindStringSubmatch(w); match != nil {
		if hours, err := strconv.Atoi(match[1]); err == nil && hours > 0 {
			return fmt.Sprintf("%dh", hours), hours * 60
		}
	}
	cleaned := strings.TrimSpace(name)
	for _, suffix := range []string{" Limit Remaining", " limit remaining", " Remaining", " remaining"} {
		if stripped, ok := strings.CutSuffix(cleaned, suffix); ok && strings.TrimSpace(stripped) != "" {
			cleaned = strings.TrimSpace(stripped)
			break
		}
	}
	if cleaned != "" {
		return cleaned, 0
	}
	return "Limit", 0
}

type tier struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type loadCodeAssistResponse struct {
	CurrentTier *tier `json:"currentTier"`
	PaidTier    *tier `json:"paidTier"`
}

// ParsePlan reads the plan from the last loadCodeAssist answer in an agy log.
func ParsePlan(logData []byte) string {
	const marker = "Response from "
	var plan string
	rem := string(logData)
	for {
		idx := strings.Index(rem, marker)
		if idx < 0 {
			break
		}
		rem = rem[idx+len(marker):]
		nl := strings.IndexByte(rem, '\n')
		if nl < 0 {
			break
		}
		header := rem[:nl]
		rem = rem[nl+1:]
		if !strings.Contains(strings.ToLower(header), "loadcodeassist") {
			continue
		}
		body := strings.TrimLeft(rem, " \t\r\n")
		if !strings.HasPrefix(body, "{") {
			continue
		}
		dec := json.NewDecoder(strings.NewReader(body))
		var resp loadCodeAssistResponse
		if err := dec.Decode(&resp); err != nil {
			continue
		}
		if offset := dec.InputOffset(); offset >= 0 && int(offset) <= len(body) {
			rem = body[offset:]
		}
		if candidate := planFromLoadCodeAssist(resp); candidate != "" {
			plan = candidate
		}
	}
	return plan
}

func planFromLoadCodeAssist(resp loadCodeAssistResponse) string {
	if resp.PaidTier != nil {
		if name := cleanPlanName(resp.PaidTier.Name); name != "" {
			return name
		}
		if mapped := planFromTierID(resp.PaidTier.ID); mapped != "" {
			return mapped
		}
	}
	if resp.CurrentTier != nil {
		if name := cleanPlanName(resp.CurrentTier.Name); name != "" {
			return name
		}
		if mapped := planFromTierID(resp.CurrentTier.ID); mapped != "" {
			return mapped
		}
	}
	return ""
}

func cleanPlanName(raw string) string {
	name := strings.TrimSpace(raw)
	if name == "" {
		return ""
	}
	if len(name) > len(" plan") && strings.EqualFold(name[len(name)-len(" plan"):], " plan") {
		name = strings.TrimSpace(name[:len(name)-len(" plan")])
	}
	if name == "" || strings.EqualFold(name, "antigravity") {
		return ""
	}
	return name
}

func planFromTierID(id string) string {
	lower := strings.ToLower(strings.TrimSpace(id))
	switch {
	case lower == "":
		return ""
	case lower == "free-tier":
		return "free"
	case lower == "standard-tier":
		return "Standard"
	case strings.Contains(lower, "enterprise"):
		return "enterprise"
	case strings.Contains(lower, "ultra"):
		return "Google AI Ultra"
	case strings.Contains(lower, "pro"):
		return "Google AI Pro"
	case strings.Contains(lower, "plus"):
		return "Google AI Plus"
	default:
		return ""
	}
}
