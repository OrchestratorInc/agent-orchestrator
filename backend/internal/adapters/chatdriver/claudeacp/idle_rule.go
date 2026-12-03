package claudeacp

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"regexp"
	"strconv"
	"sync"
	"time"
)

// Claude Code compiles its idle-compaction rule into the executable: the
// default and minimum context size, the one cache lifetime it compacts for,
// how far into that lifetime it fires, how late it still fires, and the
// rate-limit utilization under which a warning does not stop it. These change
// between releases and no setting holds them, so AO reads them from the
// installed executable rather than keeping copies. The minified names change
// on every build; the patterns key on the strings around them, which do not.
//
// The rule is in the function that answers "not_one_hour" and "lapsed":
//
//	var A=200000,B=1e5,C=0.9,D=60000 ...
//	Math.max(B, env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS ?? A)
//	if (ttl() !== H) return "not_one_hour"
//	if (!cache.warm || late > D) return "lapsed"
//	cache.lastActivityAt + (cache.expiresAt - cache.lastActivityAt) * C
//
// and the rate-limit check it calls is
//
//	status !== "allowed" && !(status === "allowed_warning" && surpassed === undefined && utilization !== undefined && utilization < W)
var (
	idleRuleAnchor    = []byte(`return"not_one_hour"`)
	warningRuleAnchor = []byte(`==="allowed_warning"&&`)

	idleRuleMinTokens = regexp.MustCompile(`Math\.max\(([\w$]+),[\w$]+\.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS\?\?([\w$]+)\)`)
	idleRuleTTL       = regexp.MustCompile(`if\([\w$]+\(\)!==([\w$]+)\)return"not_one_hour"`)
	idleRuleFireAt    = regexp.MustCompile(`\.expiresAt-[\w$]+\.lastActivityAt\)\*([\w$]+)`)
	idleRuleLapse     = regexp.MustCompile(`>([\w$]+)\)return"lapsed"`)
	warningRule       = regexp.MustCompile(`==="allowed_warning"&&[\w$]+===void 0&&[\w$]+!==void 0&&[\w$]+<([\w$]+)\)`)
	numberLiteral     = regexp.MustCompile(`^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`)
)

const (
	// idleRuleBefore and idleRuleAfter bound the code read around the anchor:
	// the rule's constants are declared just ahead of its functions.
	idleRuleBefore = 16 << 10
	idleRuleAfter  = 4 << 10
	// warningRuleBefore reaches the module's constants, which sit tens of
	// kilobytes ahead of the check.
	warningRuleBefore = 128 << 10
	scanChunk         = 8 << 20
)

// claudeIdleRule is the rule read from one executable.
type claudeIdleRule struct {
	DefaultMinTokens        int64
	MinTokensFloor          int64
	CacheTTL                time.Duration
	FireAt                  float64
	Lapse                   time.Duration
	WarningUtilizationBelow float64
}

type idleRuleKey struct {
	path    string
	size    int64
	modTime time.Time
}

type idleRuleEntry struct {
	once  sync.Once
	rule  claudeIdleRule
	found bool
	err   error
}

var idleRules sync.Map // idleRuleKey -> *idleRuleEntry

// readClaudeIdleRule reads the rule from the executable at path once per
// build. found is false when the executable has no idle compaction this
// reader recognizes, and AO then does not compact either.
func readClaudeIdleRule(path string) (claudeIdleRule, bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		return claudeIdleRule{}, false, err
	}
	key := idleRuleKey{path: path, size: info.Size(), modTime: info.ModTime()}
	value, _ := idleRules.LoadOrStore(key, &idleRuleEntry{})
	entry, _ := value.(*idleRuleEntry)
	entry.once.Do(func() {
		file, err := os.Open(path)
		if err != nil {
			entry.err = err
			return
		}
		defer func() { _ = file.Close() }()
		entry.rule, entry.found, entry.err = parseClaudeIdleRule(file, info.Size())
	})
	if entry.err != nil {
		// Read again next time: the file may have been mid-update.
		idleRules.CompareAndDelete(key, entry)
	}
	return entry.rule, entry.found, entry.err
}

func parseClaudeIdleRule(file io.ReaderAt, size int64) (claudeIdleRule, bool, error) {
	offsets, err := scanOffsets(file, size, idleRuleAnchor, warningRuleAnchor)
	if err != nil {
		return claudeIdleRule{}, false, err
	}
	resolver := &constantResolver{file: file, size: size}
	for _, at := range offsets[string(idleRuleAnchor)] {
		window, start, err := readWindow(file, size, at, idleRuleBefore, idleRuleAfter)
		if err != nil {
			return claudeIdleRule{}, false, err
		}
		names := idleRuleMinTokens.FindSubmatch(window)
		ttl := idleRuleTTL.FindSubmatch(window)
		fireAt := idleRuleFireAt.FindSubmatch(window)
		lapse := idleRuleLapse.FindSubmatch(window)
		if names == nil || ttl == nil || fireAt == nil || lapse == nil {
			continue
		}
		var rule claudeIdleRule
		values := []struct {
			name []byte
			set  func(float64) bool
		}{
			{names[2], func(v float64) bool { rule.DefaultMinTokens = int64(v); return v >= 1 }},
			{names[1], func(v float64) bool { rule.MinTokensFloor = int64(v); return v >= 1 }},
			{ttl[1], func(v float64) bool { rule.CacheTTL = time.Duration(v) * time.Millisecond; return v >= 1 }},
			{fireAt[1], func(v float64) bool { rule.FireAt = v; return v > 0 && v < 1 }},
			{lapse[1], func(v float64) bool { rule.Lapse = time.Duration(v) * time.Millisecond; return v >= 0 }},
		}
		resolved := true
		for _, value := range values {
			v, ok, err := resolver.resolve(window[:at-start], value.name)
			if err != nil {
				return claudeIdleRule{}, false, err
			}
			if !ok || !value.set(v) {
				resolved = false
				break
			}
		}
		if !resolved {
			continue
		}
		for _, at := range offsets[string(warningRuleAnchor)] {
			window, start, err := readWindow(file, size, at, warningRuleBefore, 256)
			if err != nil {
				return claudeIdleRule{}, false, err
			}
			match := warningRule.FindSubmatch(window)
			if match == nil {
				continue
			}
			v, ok, err := resolver.resolve(window[:at-start], match[1])
			if err != nil {
				return claudeIdleRule{}, false, err
			}
			if ok && v > 0 && v <= 1 {
				rule.WarningUtilizationBelow = v
				break
			}
		}
		return rule, true, nil
	}
	return claudeIdleRule{}, false, nil
}

// scanOffsets returns every offset of each needle, reading the file in chunks.
func scanOffsets(file io.ReaderAt, size int64, needles ...[]byte) (map[string][]int64, error) {
	overlap := 0
	for _, needle := range needles {
		overlap = max(overlap, len(needle)-1)
	}
	found := make(map[string][]int64, len(needles))
	buf := make([]byte, scanChunk+overlap)
	for base := int64(0); base < size; base += scanChunk {
		n, err := file.ReadAt(buf[:min(int64(len(buf)), size-base)], base)
		if err != nil && err != io.EOF {
			return nil, fmt.Errorf("read claude executable: %w", err)
		}
		data := buf[:n]
		for _, needle := range needles {
			for from := 0; ; {
				i := bytes.Index(data[from:], needle)
				if i < 0 {
					break
				}
				// A match starting in the overlap belongs to the next chunk.
				if from+i < scanChunk {
					found[string(needle)] = append(found[string(needle)], base+int64(from+i))
				}
				from += i + 1
			}
		}
	}
	return found, nil
}

func readWindow(file io.ReaderAt, size, at int64, before, after int) ([]byte, int64, error) {
	start := max(at-int64(before), 0)
	end := min(at+int64(after), size)
	window := make([]byte, end-start)
	if _, err := file.ReadAt(window, start); err != nil && err != io.EOF {
		return nil, 0, fmt.Errorf("read claude executable: %w", err)
	}
	return window, start, nil
}

// constantResolver finds the number a minified name is assigned. The nearest
// assignment ahead of its use wins; a name imported from another module is
// taken only when the executable assigns it exactly one number.
type constantResolver struct {
	file   io.ReaderAt
	size   int64
	global map[string]globalConstant
}

type globalConstant struct {
	value float64
	ok    bool
}

// resolve looks in ahead, the code before the use, then the whole executable.
func (r *constantResolver) resolve(ahead, name []byte) (float64, bool, error) {
	if value, ok := lastAssignment(ahead, name); ok {
		return value, true, nil
	}
	if cached, ok := r.global[string(name)]; ok {
		return cached.value, cached.ok, nil
	}
	needle := append(append([]byte{}, name...), '=')
	offsets, err := scanOffsets(r.file, r.size, needle)
	if err != nil {
		return 0, false, err
	}
	var result globalConstant
	numbers := 0
	for _, at := range offsets[string(needle)] {
		around, _, err := readWindow(r.file, r.size, at, 1, len(needle)+32)
		if err != nil {
			return 0, false, err
		}
		if at == 0 || !isNameBoundary(around[0]) {
			continue
		}
		if value, ok := numberAfter(around[1+len(needle):]); ok {
			numbers++
			result = globalConstant{value: value, ok: true}
		}
	}
	if numbers != 1 {
		result = globalConstant{}
	}
	if r.global == nil {
		r.global = map[string]globalConstant{}
	}
	r.global[string(name)] = result
	return result.value, result.ok, nil
}

func lastAssignment(window, name []byte) (float64, bool) {
	needle := append(append([]byte{}, name...), '=')
	for end := len(window); end > 0; {
		i := bytes.LastIndex(window[:end], needle)
		if i < 0 {
			return 0, false
		}
		end = i
		if i == 0 || !isNameBoundary(window[i-1]) {
			continue
		}
		if value, ok := numberAfter(window[i+len(needle):]); ok {
			return value, true
		}
	}
	return 0, false
}

func isNameBoundary(b byte) bool {
	switch b {
	case ',', ';', ' ', '{', '(', '\n':
		return true
	}
	return false
}

// numberAfter parses a numeric literal that the declaration ends right after.
func numberAfter(rest []byte) (float64, bool) {
	literal := numberLiteral.Find(rest)
	if literal == nil || len(literal) == len(rest) {
		return 0, false
	}
	if next := rest[len(literal)]; next != ',' && next != ';' {
		return 0, false
	}
	value, err := strconv.ParseFloat(string(literal), 64)
	return value, err == nil
}
