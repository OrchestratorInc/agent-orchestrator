package oacfile

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var (
	scpRemoteRE = regexp.MustCompile(`^[A-Za-z0-9_.-]+@([A-Za-z0-9_.-]+):(.+)$`)
	repoPathRE  = regexp.MustCompile(`^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$`)
)

// NormalizeRepo turns a GitHub repository reference (github.com/o/r,
// https://github.com/o/r.git, git@github.com:o/r.git) into github.com/o/r,
// lowercase. ok is false for anything else.
func NormalizeRepo(s string) (string, bool) {
	s = strings.TrimSpace(s)
	var host, rest string
	switch {
	case scpRemoteRE.MatchString(s):
		m := scpRemoteRE.FindStringSubmatch(s)
		host, rest = m[1], m[2]
	case strings.Contains(s, "://"):
		_, after, _ := strings.Cut(s, "://")
		if at := strings.Index(after, "@"); at >= 0 && at < strings.Index(after+"/", "/") {
			after = after[at+1:]
		}
		host, rest, _ = strings.Cut(after, "/")
	default:
		host, rest, _ = strings.Cut(s, "/")
	}
	host = strings.ToLower(strings.TrimSuffix(host, ":443"))
	rest = strings.TrimSuffix(strings.TrimSuffix(strings.Trim(rest, "/"), ".git"), "/")
	if host != "github.com" || !repoPathRE.MatchString(rest) {
		return "", false
	}
	return "github.com/" + strings.ToLower(rest), true
}

func normRepo(v any) any {
	s, ok := v.(string)
	if !ok {
		return v
	}
	if repo, ok := NormalizeRepo(s); ok {
		return repo
	}
	return s
}

func normEmail(v any) any {
	if s, ok := v.(string); ok {
		return strings.ToLower(strings.TrimSpace(s))
	}
	return v
}

// Canonical returns spec (a file-shaped spec of type t) in canonical form:
// numbers as integers where whole, durations in their largest whole unit,
// repositories as github.com/o/r, emails lowercase, sets (env, shared) sorted,
// steps with only a command written as a string, image step defaults left out
// and schedules as cron when they fit. adopt, id and x- keys are dropped.
// Values it cannot read are kept as they are. spec is not changed.
func Canonical(t Type, spec map[string]any) map[string]any {
	out, _ := plain(spec).(map[string]any)
	if out == nil {
		out = map[string]any{}
	}
	for key := range out {
		if key == "adopt" || key == "id" || strings.HasPrefix(key, "x-") {
			delete(out, key)
		}
	}
	switch t {
	case TypeProject:
		mapKey(out, "repo", normRepo)
		mapList(out, "repos", normRepo)
		mapList(out, "setup", normProjectStep)
		mapList(out, "cleanup", normProjectStep)
		mapList(out, "refresh", normProjectStep)
		if orchestrator, ok := out["orchestrator"].(map[string]any); ok {
			dropExtensions(orchestrator)
		}
		if snapshot, ok := out["snapshot"].(map[string]any); ok {
			dropExtensions(snapshot)
			mapKey(snapshot, "refresh_every", durationValue)
		}
		sortSet(out, "env")
	case TypeImage:
		mapList(out, "setup", normImageStep)
	case TypeComputer:
		mapKey(out, "owner", normEmail)
		mapKey(out, "shared", normShared)
		if sleep, ok := out["sleep"].(map[string]any); ok {
			dropExtensions(sleep)
			mapKey(sleep, "after", durationValue)
			mapKey(sleep, "deep_after", durationValue)
		}
	case TypeOrchestrator:
		mapKey(out, "owner", normEmail)
		mapList(out, "repos", normRepo)
	case TypeAutomation:
		mapKey(out, "schedule", normSchedule)
		mapKey(out, "max_runtime", durationValue)
	}
	return out
}

func mapKey(m map[string]any, key string, f func(any) any) {
	if v, ok := m[key]; ok {
		m[key] = f(v)
	}
}

func mapList(m map[string]any, key string, f func(any) any) {
	list, ok := m[key].([]any)
	if !ok {
		return
	}
	for i, v := range list {
		list[i] = f(v)
	}
}

func sortSet(m map[string]any, key string) {
	list, ok := m[key].([]any)
	if !ok {
		return
	}
	m[key] = sortedUniqueStrings(list)
}

func sortedUniqueStrings(list []any) []any {
	var strs []string
	seen := map[string]bool{}
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			return list
		}
		if !seen[s] {
			seen[s] = true
			strs = append(strs, s)
		}
	}
	sort.Strings(strs)
	out := make([]any, len(strs))
	for i, s := range strs {
		out[i] = s
	}
	return out
}

func durationValue(v any) any {
	if s, ok := v.(string); ok {
		return normDuration(s)
	}
	return v
}

func normShared(v any) any {
	list, ok := v.([]any)
	if !ok {
		return v
	}
	for i, item := range list {
		list[i] = normEmail(item)
	}
	return sortedUniqueStrings(list)
}

func normProjectStep(v any) any {
	step, ok := v.(map[string]any)
	if !ok {
		return v
	}
	for key := range step {
		if strings.HasPrefix(key, "x-") {
			delete(step, key)
		}
	}
	mapKey(step, "timeout", durationValue)
	if command, ok := step["command"].(string); ok && len(step) == 1 {
		return command
	}
	return step
}

// DefaultImageStepTimeout is an image setup step's timeout when it sets none.
const DefaultImageStepTimeout = "10m"

func normImageStep(v any) any {
	step, ok := v.(map[string]any)
	if !ok {
		return v
	}
	for key := range step {
		if strings.HasPrefix(key, "x-") {
			delete(step, key)
		}
	}
	mapKey(step, "timeout", durationValue)
	if step["timeout"] == DefaultImageStepTimeout {
		delete(step, "timeout")
	}
	if step["user"] == "root" {
		delete(step, "user")
	}
	if run, ok := step["run"].(string); ok && len(step) == 1 {
		return run
	}
	return step
}

// plain copies a JSON-shaped value, turning whole numbers into int64 and
// json.Number into int64 or float64.
func plain(v any) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, item := range x {
			out[k] = plain(item)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = plain(item)
		}
		return out
	case []string:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = item
		}
		return out
	case float64:
		if x == math.Trunc(x) && math.Abs(x) < 1<<53 {
			return int64(x)
		}
		return x
	case float32:
		return plain(float64(x))
	case int:
		return int64(x)
	case int32:
		return int64(x)
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return n
		}
		if f, err := x.Float64(); err == nil {
			return plain(f)
		}
		return x.String()
	case map[string]string:
		out := make(map[string]any, len(x))
		for k, item := range x {
			out[k] = item
		}
		return out
	}
	return v
}

// CanonicalJSON encodes a JSON-shaped value deterministically: object keys
// sorted, no insignificant space, no HTML escaping, whole numbers as integers.
func CanonicalJSON(v any) ([]byte, error) {
	var b bytes.Buffer
	if err := writeCanonical(&b, plain(v)); err != nil {
		return nil, err
	}
	return b.Bytes(), nil
}

func writeCanonical(b *bytes.Buffer, v any) error {
	switch x := v.(type) {
	case nil:
		b.WriteString("null")
	case bool:
		b.WriteString(strconv.FormatBool(x))
	case int64:
		b.WriteString(strconv.FormatInt(x, 10))
	case float64:
		b.WriteString(strconv.FormatFloat(x, 'g', -1, 64))
	case string:
		writeString(b, x)
	case []any:
		b.WriteByte('[')
		for i, item := range x {
			if i > 0 {
				b.WriteByte(',')
			}
			if err := writeCanonical(b, item); err != nil {
				return err
			}
		}
		b.WriteByte(']')
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		b.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				b.WriteByte(',')
			}
			writeString(b, k)
			b.WriteByte(':')
			if err := writeCanonical(b, x[k]); err != nil {
				return err
			}
		}
		b.WriteByte('}')
	default:
		data, err := json.Marshal(x)
		if err != nil {
			return err
		}
		dec := json.NewDecoder(bytes.NewReader(data))
		dec.UseNumber()
		var generic any
		if err := dec.Decode(&generic); err != nil {
			return err
		}
		return writeCanonical(b, plain(generic))
	}
	return nil
}

func writeString(b *bytes.Buffer, s string) {
	var tmp bytes.Buffer
	enc := json.NewEncoder(&tmp)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	b.Write(bytes.TrimRight(tmp.Bytes(), "\n"))
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// SpecHash is the lowercase hex SHA-256 of the canonical JSON of Canonical(t,
// spec). An image's version is a new one exactly when its SpecHash changes,
// and a live resource's Version is its SpecHash.
func SpecHash(t Type, spec map[string]any) (string, error) {
	data, err := CanonicalJSON(Canonical(t, spec))
	if err != nil {
		return "", err
	}
	return sha256Hex(data), nil
}

// FileHash identifies a file's content: "sha256:" and the hex SHA-256 of its
// bytes with CRLF line ends read as LF.
func FileHash(data []byte) string {
	return "sha256:" + sha256Hex(bytes.ReplaceAll(data, []byte("\r\n"), []byte("\n")))
}

// ChangeID is a change's stable id: identical inputs give identical ids
// across re-plans. beforeVersion is the live resource's Version ("" when it
// does not exist) and after the desired canonical spec (nil for a delete).
func ChangeID(a Address, action Action, beforeVersion string, after map[string]any) string {
	data, err := CanonicalJSON(after)
	if err != nil {
		data = []byte(fmt.Sprint(after))
	}
	sum := sha256.Sum256([]byte(a.String() + "|" + string(action) + "|" + beforeVersion + "|" + string(data)))
	return "chg_" + hex.EncodeToString(sum[:])[:12]
}

// dropExtensions removes x- keys from a settings object, as Parse does. Not
// for command-name maps, where an x- name can be a command.
func dropExtensions(m map[string]any) {
	for key := range m {
		if strings.HasPrefix(key, "x-") {
			delete(m, key)
		}
	}
}
