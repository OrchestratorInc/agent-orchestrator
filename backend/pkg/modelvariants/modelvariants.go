// Package modelvariants folds model catalogs that list one entry per reasoning
// effort (Antigravity's "gemini-4-neon-high", Cursor's "gpt-5.5-extra-high")
// into one entry per model with its efforts, and maps a model and effort back
// to the variant id the agent's CLI accepts.
package modelvariants

import (
	"slices"
	"strings"
)

// EffortOrder is every effort level a variant id can carry, lowest first.
var EffortOrder = []string{"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}

// Model is one catalog entry as the agent listed it.
type Model struct {
	ID    string
	Label string
	// Default marks the entry the agent selects on its own.
	Default bool
	// HasEfforts marks an entry that already reports its efforts; it is never folded.
	HasEfforts bool
}

// Family is one model of a folded catalog.
type Family struct {
	ID    string
	Label string
	// Members are the indexes of the input entries folded into this family, in order.
	Members []int
	// Efforts are the levels the family's variants offer, lowest first.
	Efforts       []string
	DefaultEffort string
	// Variants maps each effort to the variant id that runs it.
	Variants map[string]string
	Default  bool
	// Folded is false for an entry passed through unchanged.
	Folded bool
}

// Split reads the effort a variant id carries. ok is false when id names no
// effort, and for real model names such as "gpt-5.1-codex-max".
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

// realModelName reports an effort word that is part of a model's own name:
// "gpt-5.1-codex-max", "qwen3-max", "mistral-medium".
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

// Collapse folds effort variants of the same model into one family. Only
// entries without efforts of their own are folded, and only when the catalog
// lists the model at two or more efforts, or the label spells the effort out
// ("Gemini 4 Neon (High)", "GPT-5.5 Extra High Fast"). Every other entry passes through.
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
			// Cursor names the variant it runs by default without its effort:
			// "Claude Opus 4.7" is claude-opus-4-7-xhigh beside "Claude Opus 4.7 High".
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

// VariantID is the id of the family's variant at effort, or at its default
// effort when effort is empty. ok is false when the family has no such variant.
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

// Compose builds a variant id from a model and effort when no catalog is at
// hand: the effort goes before a trailing "-fast", as Cursor and Antigravity
// list them. An id that already carries an effort is returned unchanged.
func Compose(model, effort string) string {
	model, effort = strings.TrimSpace(model), strings.TrimSpace(effort)
	if model == "" || effort == "" {
		return model
	}
	if _, _, ok := Split(model); ok {
		return model
	}
	if base, found := strings.CutSuffix(model, "-fast"); found {
		return base + "-" + effort + "-fast"
	}
	return model + "-" + effort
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

// labelEffort reads the effort a label spells out among its trailing settings.
// Max and Ultra are left out: they also end real model names ("Gemini 9 Ultra").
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

// endsWithEffortWord reports a label whose settings include Max or Ultra,
// which labelEffort leaves out.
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

// baseLabel removes the effort from a variant's label: "Gemini 4 Neon (High)"
// is "Gemini 4 Neon", "Claude Opus 4.7 High Thinking" is "Claude Opus 4.7 Thinking".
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
