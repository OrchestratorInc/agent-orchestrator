// Package modelvariants folds per-effort model ids ("gemini-4-neon-high") into models with efforts.
package modelvariants

import (
	"slices"
	"strings"
)

// EffortOrder is every effort level a variant id can carry, lowest first.
var EffortOrder = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}

// Model is one catalog entry as the agent listed it.
type Model struct {
	ID      string
	Label   string
	Default bool
	// HasEfforts entries are never folded.
	HasEfforts bool
}

// Family is one model of a folded catalog.
type Family struct {
	ID    string
	Label string
	// Members are indexes into the input.
	Members       []int
	Efforts       []string
	DefaultEffort string
	Variants      map[string]string
	Default       bool
	Folded        bool
}

// Split reads the effort a variant id carries; real names like "gpt-5.1-codex-max" carry none.
func Split(id string) (base, effort string, ok bool) {
	tokens := strings.Split(id, "-")
	effortAt := -1
	seen := map[string]bool{}
	for end := len(tokens); end > 1; end-- {
		last := strings.ToLower(tokens[end-1])
		if (last == "fast" || last == "thinking") && !seen[last] {
			seen[last] = true
			continue
		}
		if last == "high" && end > 2 && strings.EqualFold(tokens[end-2], "extra") {
			effortAt, effort = end-2, "xhigh"
			break
		}
		if !slices.Contains(EffortOrder, last) || realModelName(tokens[:end-1], last) {
			break
		}
		effortAt, effort = end-1, last
		break
	}
	if effortAt < 1 {
		return id, "", false
	}
	width := 1
	if strings.EqualFold(tokens[effortAt], "extra") {
		width = 2
	}
	rest := append(append([]string(nil), tokens[:effortAt]...), tokens[effortAt+width:]...)
	return strings.Join(rest, "-"), effort, true
}

// realModelName reports an effort word that is part of the model's name ("qwen3-max").
func realModelName(before []string, word string) bool {
	previous := strings.ToLower(before[len(before)-1])
	first := strings.ToLower(before[0])
	switch {
	case word == "max" && previous == "codex":
		return true
	case strings.HasPrefix(first, "qwen"), strings.HasPrefix(first, "mistral"):
		return true
	}
	return false
}

// Collapse folds a model listed at two or more efforts, or whose label names its effort.
func Collapse(models []Model) []Family {
	type parsed struct {
		base, effort string
	}
	parts := make([]parsed, len(models))
	efforts := map[string]map[string]bool{}
	for i, model := range models {
		parts[i] = parsed{base: model.ID}
		if model.HasEfforts {
			continue
		}
		if base, effort, ok := Split(model.ID); ok {
			parts[i] = parsed{base: base, effort: effort}
			if efforts[base] == nil {
				efforts[base] = map[string]bool{}
			}
			efforts[base][effort] = true
		}
	}
	plainIDs := map[string]bool{}
	for i, model := range models {
		if !model.HasEfforts && parts[i].effort == "" {
			plainIDs[model.ID] = true
		}
	}
	folded := map[string]bool{}
	for i, model := range models {
		part := parts[i]
		if part.effort == "" {
			continue
		}
		listed := len(efforts[part.base])
		if plainIDs[part.base] {
			listed++
		}
		if listed >= 2 || labelEffort(model.Label) == part.effort {
			folded[part.base] = true
		}
	}
	folds := func(i int) bool {
		return !models[i].HasEfforts && folded[parts[i].base] && (parts[i].effort != "" || plainIDs[parts[i].base])
	}
	var families []Family
	index := map[string]int{}
	for i, model := range models {
		if !folds(i) {
			families = append(families, Family{ID: model.ID, Label: model.Label, Members: []int{i}, Default: model.Default})
			continue
		}
		base := parts[i].base
		at, ok := index[base]
		if !ok {
			at = len(families)
			index[base] = at
			families = append(families, Family{ID: base, Variants: map[string]string{}, Folded: true})
		}
		families[at].Members = append(families[at].Members, i)
	}
	for f := range families {
		family := &families[f]
		if !family.Folded {
			continue
		}
		explicit := map[string]bool{}
		plain := -1
		for _, member := range family.Members {
			if parts[member].effort == "" {
				if plain < 0 {
					plain = member
				}
				continue
			}
			explicit[parts[member].effort] = true
		}
		implied := ""
		if plain >= 0 && !explicit["medium"] {
			implied = "medium"
		}
		defaultEffort, defaultMember := "", -1
		for _, member := range family.Members {
			effort := parts[member].effort
			if effort == "" {
				effort = implied
			}
			if _, taken := family.Variants[effort]; !taken {
				family.Variants[effort] = models[member].ID
			}
			if models[member].Default {
				family.Default = true
				if defaultMember < 0 {
					defaultEffort, defaultMember = effort, member
				}
			}
		}
		for _, effort := range EffortOrder {
			if _, ok := family.Variants[effort]; ok {
				family.Efforts = append(family.Efforts, effort)
			}
		}
		if defaultMember < 0 && plain >= 0 {
			defaultEffort, defaultMember = implied, plain
		}
		if defaultMember < 0 {
			// Cursor's default variant has no effort in its label ("Claude Opus 4.7").
			for _, member := range family.Members {
				label := strings.TrimSpace(models[member].Label)
				if label != "" && label != models[member].ID && labelEffort(label) == "" && !endsWithEffortWord(label) {
					defaultEffort, defaultMember = parts[member].effort, member
					break
				}
			}
		}
		if defaultMember < 0 {
			for _, effort := range []string{"high", "medium"} {
				if _, ok := family.Variants[effort]; ok {
					defaultEffort = effort
					break
				}
			}
			if defaultEffort == "" && len(family.Efforts) > 0 {
				defaultEffort = family.Efforts[0]
			}
		}
		family.DefaultEffort = defaultEffort
		label := ""
		for _, member := range family.Members {
			candidate := baseLabel(models[member].Label, models[member].ID, family.ID)
			if label == "" || len(candidate) < len(label) {
				label = candidate
			}
		}
		family.Label = label
	}
	return families
}

// VariantID is the family's id at effort, or at its default effort when empty.
func (f Family) VariantID(effort string) (string, bool) {
	if !f.Folded {
		return f.ID, effort == ""
	}
	if effort == "" {
		if id, ok := f.Variants[f.DefaultEffort]; ok && f.DefaultEffort != "" {
			return id, true
		}
		if id, ok := f.Variants[""]; ok {
			return id, true
		}
	}
	id, ok := f.Variants[effort]
	return id, ok
}

var labelEfforts = map[string]string{
	"none": "none", "minimal": "minimal", "low": "low", "medium": "medium", "high": "high",
	"xhigh": "xhigh", "max": "max", "ultra": "ultra",
}

// parenthesizedEffort reads Antigravity's "(High)" label suffix.
func parenthesizedEffort(label string) string {
	label = strings.TrimSpace(label)
	open := strings.LastIndex(label, "(")
	if open < 0 || !strings.HasSuffix(label, ")") {
		return ""
	}
	word := strings.ToLower(strings.ReplaceAll(label[open+1:len(label)-1], " ", ""))
	if word == "extrahigh" {
		return "xhigh"
	}
	return labelEfforts[word]
}

// labelEffort reads a label's trailing effort, except Max and Ultra, which end real names.
func labelEffort(label string) string {
	if effort := parenthesizedEffort(label); effort != "" {
		return effort
	}
	words := strings.Fields(label)
	for end := len(words); end > 1; end-- {
		word := strings.ToLower(words[end-1])
		switch {
		case word == "fast" || word == "thinking":
			continue
		case word == "high" && end > 2 && strings.EqualFold(words[end-2], "extra"):
			return "xhigh"
		case word != "max" && word != "ultra":
			return labelEfforts[word]
		}
		return ""
	}
	return ""
}

// endsWithEffortWord reports a label ending in Max or Ultra.
func endsWithEffortWord(label string) bool {
	words := strings.Fields(label)
	for end := len(words); end > 1; end-- {
		switch word := strings.ToLower(words[end-1]); word {
		case "fast", "thinking":
			continue
		case "max", "ultra":
			return true
		}
		return false
	}
	return false
}

// baseLabel removes the effort from a variant's label ("Gemini 4 Neon (High)").
func baseLabel(label, id, base string) string {
	label = strings.TrimSpace(label)
	if label == "" || label == id {
		return base
	}
	if effort := parenthesizedEffort(label); effort != "" {
		return strings.TrimSpace(label[:strings.LastIndex(label, "(")])
	}
	words := strings.Fields(label)
	for end := len(words); end > 1; end-- {
		word := strings.ToLower(words[end-1])
		if word == "fast" || word == "thinking" {
			continue
		}
		if word == "high" && end > 2 && strings.EqualFold(words[end-2], "extra") {
			return strings.Join(append(words[:end-2:end-2], words[end:]...), " ")
		}
		if _, ok := labelEfforts[word]; ok && !strings.EqualFold(words[end-2], "codex") {
			return strings.Join(append(words[:end-1:end-1], words[end:]...), " ")
		}
		break
	}
	return label
}
