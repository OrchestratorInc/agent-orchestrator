package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"
	"unicode"
)

// The registry file, nested the way an ID reads: codebase, area, place, cause.

type registry struct {
	Version      int           `json:"version"`
	SharedCauses []sharedCause `json:"sharedCauses"`
	Codebases    []codebase    `json:"codebases"`
}

type sharedCause struct {
	Number  int    `json:"number"`
	Name    string `json:"name"`
	Meaning string `json:"meaning"`
}

type codebase struct {
	Digit   int    `json:"digit"`
	Name    string `json:"name"`
	Private bool   `json:"private,omitempty"`
	Areas   []area `json:"areas,omitempty"`
}

type area struct {
	Number    int      `json:"number"`
	Name      string   `json:"name"`
	Block     int      `json:"block"`
	Paths     []string `json:"paths"`
	Converted *bool    `json:"converted"`
	Places    []place  `json:"places"`
}

type place struct {
	Number  int     `json:"number"`
	Name    string  `json:"name"`
	File    string  `json:"file"`
	Meaning string  `json:"meaning"`
	Status  string  `json:"status"`
	Causes  []cause `json:"causes,omitempty"`
}

type cause struct {
	Number  int    `json:"number"`
	Shared  bool   `json:"shared,omitempty"`
	Name    string `json:"name,omitempty"`
	Meaning string `json:"meaning,omitempty"`
	Status  string `json:"status,omitempty"`
}

const (
	statusActive  = "active"
	statusRetired = "retired"

	maxArea        = 999
	maxPlace       = 9999
	maxSharedCause = 19
	maxCause       = 98
)

var identifier = regexp.MustCompile(`^[A-Z][A-Za-z0-9]*$`)

func loadRegistry(path string) (*registry, error) {
	data, err := os.ReadFile(path) //nolint:gosec // G304: the path is a build-time flag
	if err != nil {
		return nil, fmt.Errorf("read registry: %w", err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var reg registry
	if err := dec.Decode(&reg); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return &reg, nil
}

// problems collects every rule a registry breaks, so one run reports them all.
type problems []string

func (p *problems) addf(format string, a ...any) { *p = append(*p, fmt.Sprintf(format, a...)) }

func (p problems) err() error {
	if len(p) == 0 {
		return nil
	}
	return fmt.Errorf("the error ID registry is invalid:\n  %s", strings.Join(p, "\n  "))
}

func validStatus(s string) bool { return s == statusActive || s == statusRetired }

// blockRange is the numbers a block holds: 1 to 99 for the first block, then
// 100 numbers each, with 999 the last number there is.
func blockRange(block int) (lo, hi int, ok bool) {
	switch {
	case block == 1:
		return 1, 99, true
	case block >= 100 && block <= 900 && block%100 == 0:
		return block, min(block+99, maxArea), true
	}
	return 0, 0, false
}

// validate checks every rule that makes an ID unique and stable: each number is
// in range and unique at its own level, areas sit inside their block, names
// are identifiers and unique, and shared causes exist.
func (reg *registry) validate() error {
	var p problems
	if reg.Version != 1 {
		p.addf("version is %d, want 1", reg.Version)
	}
	shared := map[int]sharedCause{}
	sharedNames := map[string]bool{}
	for _, sc := range reg.SharedCauses {
		where := fmt.Sprintf("shared cause %d", sc.Number)
		if sc.Number < 1 || sc.Number > maxSharedCause {
			p.addf("%s: number is outside 1 to %d", where, maxSharedCause)
		}
		if _, dup := shared[sc.Number]; dup {
			p.addf("%s: number is used twice", where)
		}
		shared[sc.Number] = sc
		checkName(&p, where, sc.Name, sharedNames)
		checkMeaning(&p, where, sc.Meaning)
	}
	digits := map[int]bool{}
	for _, cb := range reg.Codebases {
		where := fmt.Sprintf("codebase %d", cb.Digit)
		if cb.Digit < 1 || cb.Digit > 9 {
			p.addf("%s: digit is outside 1 to 9", where)
		}
		if digits[cb.Digit] {
			p.addf("%s: digit is used twice", where)
		}
		digits[cb.Digit] = true
		if cb.Name == "" {
			p.addf("%s: name is missing", where)
		}
		if cb.Private && len(cb.Areas) > 0 {
			p.addf("%s: a private codebase lists no areas here", where)
		}
		cb.validateAreas(&p, where, shared)
	}
	return p.err()
}

func (cb codebase) validateAreas(p *problems, cbWhere string, shared map[int]sharedCause) {
	numbers := map[int]bool{}
	names := map[string]bool{}
	constants := map[string]string{}
	// The cause constants and tables exist only in Go output, so only a
	// codebase with one reserves their names.
	goOutput := hasGoOutput(cb.Digit)
	if goOutput {
		for _, sc := range shared {
			constants["Cause"+sc.Name] = "shared cause " + sc.Name
		}
	}
	claim := func(where, name string) {
		if other, dup := constants[name]; dup {
			p.addf("%s: constant %s is also produced by %s", where, name, other)
		}
		constants[name] = where
	}
	for _, a := range cb.Areas {
		where := fmt.Sprintf("%s area %03d %s", cbWhere, a.Number, a.Name)
		if a.Number < 1 || a.Number > maxArea {
			p.addf("%s: number is outside 1 to %d", where, maxArea)
		}
		if numbers[a.Number] {
			p.addf("%s: number is used twice", where)
		}
		numbers[a.Number] = true
		checkName(p, where, a.Name, names)
		if lo, hi, ok := blockRange(a.Block); !ok {
			p.addf("%s: block %d is not a block", where, a.Block)
		} else if a.Number < lo || a.Number > hi {
			p.addf("%s: number is outside its block %03d to %03d", where, lo, hi)
		}
		if len(a.Paths) == 0 {
			p.addf("%s: paths is missing", where)
		}
		if a.Converted == nil {
			p.addf("%s: converted is missing", where)
		}
		if a.Places == nil {
			p.addf("%s: places is missing", where)
		}
		a.validatePlaces(p, where, shared)
		a.validateAreaCauses(p, where)
		for _, e := range entriesOf(cb.Digit, a, shared) {
			claim(where, e.Name)
		}
		if !goOutput {
			continue
		}
		for _, c := range areaCauses(a) {
			claim(where, a.Name+"Cause"+c.Name)
		}
		for _, pl := range a.Places {
			if pl.Status != statusRetired {
				claim(where, a.Name+pl.Name+"Causes")
			}
		}
	}
}

// hasGoOutput reports whether the codebase with this digit is written to Go.
func hasGoOutput(digit int) bool {
	for _, out := range outputs {
		if out.digit == digit && !out.ts {
			return true
		}
	}
	return false
}

// validateAreaCauses keeps an area's own causes the same at every place: a
// name has one number and a number one name, so each becomes one constant.
func (a area) validateAreaCauses(p *problems, areaWhere string) {
	numbers := map[string]int{}
	names := map[int]string{}
	for _, pl := range a.Places {
		for _, c := range pl.Causes {
			if c.Shared || c.Name == "" {
				continue
			}
			if n, ok := numbers[c.Name]; ok && n != c.Number {
				p.addf("%s: cause %s is %02d at one place and %02d at another", areaWhere, c.Name, n, c.Number)
			}
			if name, ok := names[c.Number]; ok && name != c.Name {
				p.addf("%s: cause %02d is %s at one place and %s at another", areaWhere, c.Number, name, c.Name)
			}
			numbers[c.Name], names[c.Number] = c.Number, c.Name
		}
	}
}

func (a area) validatePlaces(p *problems, areaWhere string, shared map[int]sharedCause) {
	numbers := map[int]bool{}
	names := map[string]bool{}
	for _, pl := range a.Places {
		where := fmt.Sprintf("%s place %04d %s", areaWhere, pl.Number, pl.Name)
		if pl.Number < 1 || pl.Number > maxPlace {
			p.addf("%s: number is outside 1 to %d", where, maxPlace)
		}
		if numbers[pl.Number] {
			p.addf("%s: number is used twice", where)
		}
		numbers[pl.Number] = true
		checkName(p, where, pl.Name, names)
		if pl.File == "" {
			p.addf("%s: file is missing", where)
		}
		checkMeaning(p, where, pl.Meaning)
		if !validStatus(pl.Status) {
			p.addf("%s: status %q is not active or retired", where, pl.Status)
		}
		pl.validateCauses(p, where, shared)
	}
}

func (pl place) validateCauses(p *problems, placeWhere string, shared map[int]sharedCause) {
	numbers := map[int]bool{}
	names := map[string]bool{}
	for _, c := range pl.Causes {
		where := fmt.Sprintf("%s cause %02d", placeWhere, c.Number)
		if c.Number < 1 || c.Number > maxCause {
			p.addf("%s: number is outside 1 to %d (0 is never written, every place has it)", where, maxCause)
		}
		if numbers[c.Number] {
			p.addf("%s: number is used twice", where)
		}
		numbers[c.Number] = true
		if c.Status != "" && !validStatus(c.Status) {
			p.addf("%s: status %q is not active or retired", where, c.Status)
		}
		if c.Number >= 1 && c.Number <= maxSharedCause {
			sc, ok := shared[c.Number]
			switch {
			case !c.Shared:
				p.addf("%s: causes 1 to %d must be \"shared\": true", where, maxSharedCause)
			case !ok:
				p.addf("%s: shared cause %d is not in sharedCauses", where, c.Number)
			case c.Name != "" || c.Meaning != "":
				p.addf("%s: a shared cause takes its name and meaning from sharedCauses", where)
			case names[sc.Name]:
				p.addf("%s: name %q is used twice", where, sc.Name)
			default:
				names[sc.Name] = true
			}
			continue
		}
		if c.Shared {
			p.addf("%s: only causes 1 to %d are shared", where, maxSharedCause)
		}
		checkName(p, where, c.Name, names)
		checkMeaning(p, where, c.Meaning)
		if c.Status == "" {
			p.addf("%s: status is missing", where)
		}
	}
}

// checkMeaning keeps a meaning to one line of plain text. It is written into a
// one-line Go comment and a TypeScript block comment, so a line break would
// produce Go that does not compile and "*/" would end the TypeScript comment.
func checkMeaning(p *problems, where, meaning string) {
	switch {
	case meaning == "":
		p.addf("%s: meaning is missing", where)
	case strings.ContainsFunc(meaning, unicode.IsControl):
		p.addf("%s: meaning must be one line, with no line break or control character", where)
	case strings.Contains(meaning, "*/"):
		p.addf("%s: meaning must not contain \"*/\"", where)
	}
}

func checkName(p *problems, where, name string, seen map[string]bool) {
	switch {
	case name == "":
		p.addf("%s: name is missing", where)
	case !identifier.MatchString(name):
		p.addf("%s: name %q is not a PascalCase identifier", where, name)
	case seen[name]:
		p.addf("%s: name %q is used twice", where, name)
	}
	seen[name] = true
}

// compareBase checks that nothing the base registry holds was removed,
// renumbered or renamed. Retiring an entry is the only way out.
func (reg *registry) compareBase(base *registry) error {
	var p problems
	shared := map[int]string{}
	for _, sc := range reg.SharedCauses {
		shared[sc.Number] = sc.Name
	}
	for _, sc := range base.SharedCauses {
		keeps(&p, fmt.Sprintf("shared cause %d %s", sc.Number, sc.Name), sc.Name, shared, sc.Number)
	}
	codebases := map[int]codebase{}
	for _, cb := range reg.Codebases {
		codebases[cb.Digit] = cb
	}
	for _, baseCB := range base.Codebases {
		where := fmt.Sprintf("codebase %d", baseCB.Digit)
		cb, ok := codebases[baseCB.Digit]
		if !ok {
			p.addf("%s was removed", where)
			continue
		}
		areas := map[int]area{}
		areaNames := map[int]string{}
		for _, a := range cb.Areas {
			areas[a.Number], areaNames[a.Number] = a, a.Name
		}
		for _, baseArea := range baseCB.Areas {
			areaWhere := fmt.Sprintf("%s area %03d %s", where, baseArea.Number, baseArea.Name)
			if !keeps(&p, areaWhere, baseArea.Name, areaNames, baseArea.Number) {
				continue
			}
			comparePlaces(&p, areaWhere, baseArea, areas[baseArea.Number])
		}
	}
	return p.err()
}

func comparePlaces(p *problems, areaWhere string, baseArea, a area) {
	places := map[int]place{}
	placeNames := map[int]string{}
	for _, pl := range a.Places {
		places[pl.Number], placeNames[pl.Number] = pl, pl.Name
	}
	for _, basePlace := range baseArea.Places {
		placeWhere := fmt.Sprintf("%s place %04d %s", areaWhere, basePlace.Number, basePlace.Name)
		if !keeps(p, placeWhere, basePlace.Name, placeNames, basePlace.Number) {
			continue
		}
		now := places[basePlace.Number]
		staysRetired(p, placeWhere, basePlace.Status, now.Status)
		causes := map[int]string{}
		statuses := map[int]string{}
		for _, c := range now.Causes {
			causes[c.Number], statuses[c.Number] = c.Name, c.Status
		}
		for _, baseCause := range basePlace.Causes {
			causeWhere := fmt.Sprintf("%s cause %02d %s", placeWhere, baseCause.Number, baseCause.Name)
			if keeps(p, causeWhere, baseCause.Name, causes, baseCause.Number) {
				staysRetired(p, causeWhere, baseCause.Status, statuses[baseCause.Number])
			}
		}
	}
}

// staysRetired records a problem when a retired entry is made active again:
// its ID may still be in logs and reports with the old meaning. A meaning may
// be reworded, so it is not compared; a review checks that it still says the
// same thing.
func staysRetired(p *problems, where, was, now string) {
	if was == statusRetired && now != statusRetired {
		p.addf("%s was retired and is %s again. A retired ID is never reused", strings.TrimSpace(where), now)
	}
}

// keeps reports whether the entry with this number still exists under the same
// name, and records a problem when it does not.
func keeps(p *problems, where, name string, now map[int]string, number int) bool {
	got, ok := now[number]
	switch {
	case !ok:
		p.addf("%s was removed. Entries are never deleted: mark it retired", strings.TrimSpace(where))
		return false
	case got != name:
		p.addf("%s was renamed to %s. A registered name never changes", strings.TrimSpace(where), got)
		return false
	}
	return true
}
