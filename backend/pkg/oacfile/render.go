package oacfile

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

const maxRenderedValue = 200

// RenderText renders a plan for a terminal: drift first, then each change
// with Terraform symbols (+ create, ~ update, -/+ replace, - delete; adopt
// and release spelled out), unmanaged resources, secrets, problems, and a
// closing summary line such as "Plan: 2 to add, 1 to change, 0 to replace,
// 0 to destroy." The CLI, MCP tools, the app and PR comments print the same
// text.
func RenderText(p *Plan) string {
	var b strings.Builder
	if len(p.Drift) > 0 {
		b.WriteString("Drift since the last apply (applying puts back what the file says):\n")
		for _, d := range p.Drift {
			writeDrift(&b, d, "  ")
		}
		b.WriteString("\n")
	}
	if lines := changeLines(p); len(lines) > 0 {
		for _, line := range lines {
			b.WriteString(line)
			b.WriteString("\n")
		}
		b.WriteString("\n")
	}
	if len(p.Unmanaged) > 0 {
		b.WriteString("Not managed by this file:\n")
		for _, u := range p.Unmanaged {
			fmt.Fprintf(&b, "  %s%s\n", u.Address, unmanagedDetail(u))
		}
		b.WriteString("\n")
	}
	if len(p.Secrets) > 0 {
		b.WriteString("Secrets (names only):\n")
		for _, s := range p.Secrets {
			fmt.Fprintf(&b, "  %s: %s%s\n", s.Address, s.State, parens(s.Hint))
		}
		b.WriteString("\n")
	}
	writeProblems(&b, "Warnings", p.Warnings, "  ")
	writeProblems(&b, "Errors", p.Errors, "  ")
	b.WriteString(SummaryLine(p))
	b.WriteString("\n")
	return b.String()
}

// RenderMarkdown renders a plan for a pull request body or comment: the
// summary line, the changes as a diff block, drift, unmanaged resources,
// secrets, problems, and the plan id with the command that applies exactly it.
func RenderMarkdown(p *Plan) string {
	var b strings.Builder
	fmt.Fprintf(&b, "### AO plan for `%s`\n\n", mdCode(p.Set))
	fmt.Fprintf(&b, "**%s**\n\n", SummaryLine(p))
	if lines := changeLines(p); len(lines) > 0 {
		b.WriteString("```diff\n")
		for _, line := range lines {
			b.WriteString(strings.ReplaceAll(strings.TrimPrefix(line, "  "), "```", "'''"))
			b.WriteString("\n")
		}
		b.WriteString("```\n\n")
	}
	if len(p.Drift) > 0 {
		b.WriteString("#### Drift since the last apply\n\nApplying puts back what the file says.\n\n```\n")
		for _, d := range p.Drift {
			var lines strings.Builder
			writeDrift(&lines, d, "")
			b.WriteString(strings.ReplaceAll(lines.String(), "```", "'''"))
		}
		b.WriteString("```\n\n")
	}
	if len(p.Unmanaged) > 0 {
		b.WriteString("#### Not managed by this file\n\n")
		for _, u := range p.Unmanaged {
			fmt.Fprintf(&b, "- `%s`%s\n", mdCode(u.Address.String()), mdText(unmanagedDetail(u)))
		}
		b.WriteString("\n")
	}
	if len(p.Secrets) > 0 {
		b.WriteString("#### Secrets (names only)\n\n")
		for _, s := range p.Secrets {
			fmt.Fprintf(&b, "- `%s`: %s%s\n", mdCode(s.Address.String()), s.State, mdText(parens(s.Hint)))
		}
		b.WriteString("\n")
	}
	for _, group := range []struct {
		title    string
		problems Problems
	}{{"Warnings", p.Warnings}, {"Errors", p.Errors}} {
		if len(group.problems) == 0 {
			continue
		}
		fmt.Fprintf(&b, "#### %s\n\n", group.title)
		for _, problem := range group.problems {
			fmt.Fprintf(&b, "- %s\n", mdText(problemLine(problem)))
		}
		b.WriteString("\n")
	}
	if p.ID != "" {
		fmt.Fprintf(&b, "Plan `%s`, file `%s`, base revision %d", mdCode(p.ID), mdCode(p.FileHash), p.BaseRevision)
		if !p.ExpiresAt.IsZero() {
			fmt.Fprintf(&b, ", expires %s", p.ExpiresAt.UTC().Format("2006-01-02 15:04 UTC"))
		}
		b.WriteString(".")
		if p.Applicable() && (p.HasChanges() || p.adopts() > 0) {
			fmt.Fprintf(&b, " Apply exactly this plan with `ao apply %s`.", mdCode(p.ID))
		}
		b.WriteString("\n")
	}
	return b.String()
}

// SummaryLine is the plan's closing line.
func SummaryLine(p *Plan) string {
	errs := p.Errors.Errors()
	switch {
	case p.Status == PlanInvalid:
		return fmt.Sprintf("The file is invalid: %s. Fix %s and run ao plan again.", plural(errs, "error"), them(errs))
	case errs > 0:
		return fmt.Sprintf("Plan blocked: %s. Fix %s and run ao plan again.", plural(errs, "error"), them(errs))
	case p.Options.RefreshOnly:
		return fmt.Sprintf("Refresh only: %s drifted, %s not managed. Nothing will be applied.", plural(len(p.Drift), "resource"), plural(len(p.Unmanaged), "resource"))
	}
	adopt := p.adopts()
	if !p.HasChanges() {
		if adopt == 0 {
			return "No changes."
		}
		verb := "resources will be"
		if adopt == 1 {
			verb = "resource will be"
		}
		return fmt.Sprintf("No changes. %d %s marked as managed by %s on the next apply.", adopt, verb, p.Set)
	}
	var add, change, replace, destroy, release int
	for _, c := range p.Changes {
		switch c.Action {
		case ActionCreate:
			add++
		case ActionUpdate:
			change++
		case ActionReplace:
			replace++
		case ActionDelete:
			destroy++
		case ActionRelease:
			release++
		}
	}
	line := fmt.Sprintf("Plan: %d to add, %d to change, %d to replace, %d to destroy", add, change, replace, destroy)
	if adopt > 0 {
		line += fmt.Sprintf(", %d to adopt", adopt)
	}
	if release > 0 {
		line += fmt.Sprintf(", %d to release", release)
	}
	return line + "."
}

func them(n int) string {
	if n == 1 {
		return "it"
	}
	return "them"
}

func plural(n int, noun string) string {
	if n == 1 {
		return "1 " + noun
	}
	return strconv.Itoa(n) + " " + noun + "s"
}

func parens(s string) string {
	if s == "" {
		return ""
	}
	return " (" + s + ")"
}

var symbols = map[Action]string{
	ActionCreate:  "  +",
	ActionUpdate:  "  ~",
	ActionReplace: "-/+",
	ActionDelete:  "  -",
	ActionAdopt:   "  adopt",
	ActionRelease: "  release",
	ActionNoop:    "  =",
}

func changeLines(p *Plan) []string {
	var lines []string
	for _, c := range p.Changes {
		symbol, shown := symbols[c.Action]
		if !shown {
			continue
		}
		head := fmt.Sprintf("%s %s %s", symbol, c.Type, c.Name)
		switch c.Action {
		case ActionCreate:
			head += parens(createDetail(c.Type, c.After))
		case ActionRelease:
			head += " (kept, no longer managed by " + p.Set + ")"
		case ActionNoop:
			head += " (unchanged)"
		}
		lines = append(lines, head)
		for _, d := range c.Diff {
			lines = append(lines, "      "+diffLine(d, slices.Contains(c.ForcesReplacement, d.Path)))
		}
		if c.Note != "" {
			lines = append(lines, "      # "+c.Note)
		}
	}
	return lines
}

func diffLine(d FieldDiff, forces bool) string {
	var line string
	switch d.Op {
	case OpAdd:
		line = fmt.Sprintf("+ %s: %s", d.Path, FormatValue(d.After))
	case OpRemove:
		line = fmt.Sprintf("- %s: %s", d.Path, FormatValue(d.Before))
	default:
		line = fmt.Sprintf("~ %s: %s -> %s", d.Path, FormatValue(d.Before), FormatValue(d.After))
	}
	if forces {
		line += " (forces replacement)"
	}
	return line
}

func writeDrift(b *strings.Builder, d Drift, indent string) {
	fmt.Fprintf(b, "%s~ %s %s\n", indent, d.Address.Type, d.Address.Name)
	for _, f := range d.Fields {
		var who []string
		if f.ChangedBy != "" {
			who = append(who, "by "+f.ChangedBy)
		}
		if f.ChangedAt != nil {
			who = append(who, "at "+f.ChangedAt.UTC().Format("2006-01-02 15:04 UTC"))
		}
		if f.Via != "" {
			who = append(who, "via "+f.Via)
		}
		fmt.Fprintf(b, "%s    %s: %s -> %s%s\n", indent, f.Path, FormatValue(f.Applied), FormatValue(f.Live), parens(strings.Join(who, " ")))
	}
}

func unmanagedDetail(u Unmanaged) string {
	var parts []string
	if u.CreatedBy != "" {
		parts = append(parts, "created by "+u.CreatedBy)
	}
	if !u.CreatedAt.IsZero() {
		parts = append(parts, "on "+u.CreatedAt.UTC().Format(time.DateOnly))
	}
	detail := ""
	if len(parts) > 0 {
		detail = ", " + strings.Join(parts, " ")
	}
	hint := u.Hint
	if hint == "" {
		hint = "ao adopt " + string(u.Address.Type) + " " + u.Address.Name
	}
	return detail + parens(hint)
}

func writeProblems(b *strings.Builder, title string, problems Problems, indent string) {
	if len(problems) == 0 {
		return
	}
	fmt.Fprintf(b, "%s:\n", title)
	for _, p := range problems {
		fmt.Fprintf(b, "%s%s\n", indent, problemLine(p))
	}
	b.WriteString("\n")
}

func problemLine(p Problem) string {
	if p.Line > 0 {
		return fmt.Sprintf("line %d:%d: %s", p.Line, p.Column, p.Format("")[len(fmt.Sprintf(":%d:%d: ", p.Line, p.Column)):])
	}
	return strings.TrimPrefix(p.Format(""), ": ")
}

func (p *Plan) adopts() int {
	n := 0
	for _, c := range p.Changes {
		if c.Action == ActionAdopt {
			n++
		}
	}
	return n
}

func createDetail(t Type, after map[string]any) string {
	str := func(key, fallback string) string {
		if s, ok := after[key].(string); ok {
			return s
		}
		return fallback
	}
	switch t {
	case TypeComputer:
		parts := []string{str("size", DefaultSize)}
		if desktop, _ := after["desktop"].(bool); desktop {
			parts = append(parts, "desktop")
		}
		sessions := int64(DefaultMaxSessions)
		if n, ok := plain(after["max_sessions"]).(int64); ok {
			sessions = n
		}
		parts = append(parts, plural(int(sessions), "session"))
		sleepAfter, deepAfter := DefaultSleepAfter, DefaultDeepAfter
		if sleep, ok := after["sleep"].(map[string]any); ok {
			if s, ok := sleep["after"].(string); ok {
				sleepAfter = s
			}
			if s, ok := sleep["deep_after"].(string); ok {
				deepAfter = s
			}
		}
		return strings.Join(append(parts, "sleep "+sleepAfter+" / "+deepAfter), ", ")
	case TypeImage:
		parts := []string{"from " + str("from", BaseImage)}
		if desktop, _ := after["desktop"].(bool); desktop {
			parts = append(parts, "desktop")
		}
		steps, _ := after["setup"].([]any)
		return strings.Join(append(parts, plural(len(steps), "setup step")), ", ")
	case TypeProject:
		return str("repo", "")
	case TypeOrchestrator:
		if owner := str("owner", ""); owner != "" {
			return "private, owner " + owner
		}
		return "shared orchestrator of project " + str("project", "")
	case TypeAutomation:
		schedule, _ := scheduleText(after["schedule"])
		return fmt.Sprintf("project %s, %q %s", str("project", ""), schedule, str("timezone", DefaultTimezone))
	}
	return ""
}

// FormatValue renders a field value for a plan line: strings quoted, sealed
// values as (sealed), lists and objects as compact JSON, long values cut.
func FormatValue(v any) string {
	if m, ok := v.(map[string]any); ok && len(m) == 1 {
		if _, sealed := m["sha256"]; sealed {
			return "(sealed)"
		}
	}
	var out string
	switch x := plain(v).(type) {
	case nil:
		out = "null"
	case string:
		out = strconv.Quote(x)
	default:
		data, err := CanonicalJSON(x)
		if err != nil {
			out = fmt.Sprint(x)
		} else {
			out = string(data)
		}
	}
	if runes := []rune(out); len(runes) > maxRenderedValue {
		out = string(runes[:maxRenderedValue]) + "..."
	}
	return out
}

func mdCode(s string) string { return strings.ReplaceAll(s, "`", "'") }

func mdText(s string) string {
	replacer := strings.NewReplacer("|", "\\|", "<", "&lt;", ">", "&gt;")
	return replacer.Replace(s)
}
