package workspacereader

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

// FileStatus describes a path relative to a comparison revision.
type FileStatus string

const (
	// FileUnmodified identifies an unchanged file.
	FileUnmodified FileStatus = "unmodified"
	// FileModified identifies a changed file.
	FileModified FileStatus = "modified"
	// FileAdded identifies an added file.
	FileAdded FileStatus = "added"
	// FileDeleted identifies a deleted file.
	FileDeleted FileStatus = "deleted"
	// FileRenamed identifies a renamed or copied file.
	FileRenamed FileStatus = "renamed"
)

// GitChange is one raw diff record with its optional line counts.
type GitChange struct {
	Path, PreviousPath, Object, Code string
	Status                           FileStatus
	Additions, Deletions             int
	Binary, Counted                  bool
}

// GitCommit is a commit header and its name-status or raw changes.
type GitCommit struct {
	SHA, Subject, Author string
	Timestamp            time.Time
	Changes              map[string]*GitChange
	Statuses             map[string]FileStatus
	Previous             map[string]string
	Counts               map[string][2]int
	Binary               map[string]bool
	Copied               map[string]bool
	DetailsTruncated     bool
}

// GitLogOptions bounds history and selects record and timestamp formats; Raw requires Git 2.31+.
type GitLogOptions struct {
	Details                        GitExecutor
	DetailTimeout                  time.Duration
	MaxCommits, MaxBytes           int
	Raw, CommitterTime, FindCopies bool
}

func splitGitNUL(out string) []string {
	parts := strings.Split(out, "\x00")
	if len(parts) > 0 && parts[len(parts)-1] == "" {
		parts = parts[:len(parts)-1]
	}
	return parts
}

// ParseGitChanges decodes the raw and numstat records from one Git traversal.
func ParseGitChanges(out string) (map[string]*GitChange, error) {
	parts := splitGitNUL(strings.TrimLeft(out, "\r\n"))
	changes := map[string]*GitChange{}
	index := 0
	for index < len(parts) && strings.HasPrefix(parts[index], ":") {
		fields := strings.Fields(parts[index])
		if len(fields) != 5 || index+1 >= len(parts) {
			return changes, fmt.Errorf("invalid Git raw diff record")
		}
		code := fields[4]
		oldPath := filepath.ToSlash(parts[index+1])
		newPath := oldPath
		index += 2
		status := classifyNameStatus(code)
		previous := ""
		if status == FileRenamed {
			if index >= len(parts) {
				return changes, fmt.Errorf("invalid Git rename record")
			}
			newPath = filepath.ToSlash(parts[index])
			index++
			previous = oldPath
		}
		changes[newPath] = &GitChange{Path: newPath, PreviousPath: previous, Status: status, Object: fields[3], Code: strings.TrimRight(code, "0123456789"), Binary: status != FileDeleted}
	}
	eachGitNumstatParts(parts[index:], func(path string, values [2]int, text bool) {
		if change, ok := changes[path]; ok {
			change.Counted = true
			change.Additions, change.Deletions = values[0], values[1]
			change.Binary = !text
		}
	})
	return changes, nil
}

// ParseGitNumstat reads text line counts, omitting binary records.
func ParseGitNumstat(out string) map[string][2]int {
	counts := map[string][2]int{}
	eachGitNumstat(out, func(path string, values [2]int, text bool) {
		if text {
			counts[path] = values
		}
	})
	return counts
}

// ParseGitNameStatus reads statuses and rename sources from NUL-separated records.
func ParseGitNameStatus(out string) (map[string]FileStatus, map[string]string) {
	statuses, previous, _ := parseGitNameStatus(out)
	return statuses, previous
}

func parseGitNameStatus(out string) (map[string]FileStatus, map[string]string, map[string]bool) {
	parts := splitGitNUL(out)
	statuses := map[string]FileStatus{}
	previous := map[string]string{}
	var copied map[string]bool
	for i := 0; i < len(parts); {
		statusCode, paths, next := parseGitStatusRecord(parts, i)
		i = next
		if statusCode == "" || len(paths) == 0 {
			continue
		}
		status := classifyNameStatus(statusCode)
		rel := filepath.ToSlash(paths[len(paths)-1])
		statuses[rel] = status
		if status == FileRenamed && len(paths) > 1 {
			previous[rel] = filepath.ToSlash(paths[0])
			if statusCode[0] == 'C' {
				if copied == nil {
					copied = map[string]bool{}
				}
				copied[rel] = true
			}
		}
	}
	return statuses, previous, copied
}

func parseGitStatusRecord(parts []string, i int) (string, []string, int) {
	if i >= len(parts) {
		return "", nil, i + 1
	}
	token := parts[i]
	if fields := strings.Split(token, "\t"); len(fields) >= 2 {
		status := fields[0]
		if status == "" {
			return "", nil, i + 1
		}
		if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
			if len(fields) >= 3 {
				return status, []string{fields[1], fields[2]}, i + 1
			}
			return status, fields[1:], i + 1
		}
		return status, []string{fields[1]}, i + 1
	}
	status := token
	if strings.HasPrefix(status, "R") || strings.HasPrefix(status, "C") {
		if i+2 >= len(parts) {
			return status, nil, len(parts)
		}
		return status, []string{parts[i+1], parts[i+2]}, i + 3
	}
	if i+1 >= len(parts) {
		return status, nil, len(parts)
	}
	return status, []string{parts[i+1]}, i + 2
}

func classifyNameStatus(status string) FileStatus {
	switch status[0] {
	case 'A':
		return FileAdded
	case 'D':
		return FileDeleted
	case 'R', 'C':
		return FileRenamed
	case 'M', 'T':
		return FileModified
	default:
		return FileModified
	}
}

func eachGitNumstat(out string, visit func(string, [2]int, bool)) {
	eachGitNumstatParts(splitGitNUL(out), visit)
}
func eachGitNumstatParts(parts []string, visit func(string, [2]int, bool)) {
	for i := 0; i < len(parts); {
		fields := strings.SplitN(parts[i], "\t", 3)
		i++
		if len(fields) < 3 {
			continue
		}
		additions, addOK := parseNumstatField(fields[0])
		deletions, delOK := parseNumstatField(fields[1])
		rel := fields[2]
		if rel == "" && i+2 <= len(parts) {
			rel = parts[i+1]
			i += 2
		}
		if rel == "" {
			continue
		}
		visit(filepath.ToSlash(rel), [2]int{additions, deletions}, addOK && delOK)
	}
}

func parseNumstatField(raw string) (int, bool) {
	if raw == "-" {
		return 0, false
	}
	n, err := strconv.Atoi(raw)
	return n, err == nil
}

func wholeCommitChunks(out string, capped bool) string {
	if !capped {
		return out
	}
	if end := strings.LastIndexByte(out, '\x1e'); end >= 0 {
		return out[:end]
	}
	return ""
}

// parseGitLog reads complete commit chunks containing name-status or raw changes.
func parseGitLog(out string, capped bool, maxCommits int) ([]GitCommit, bool) {
	chunks := strings.Split(wholeCommitChunks(out, capped), "\x1e")
	commits := make([]GitCommit, 0, len(chunks)-1)
	for _, chunk := range chunks[1:] {
		headerEnd := strings.IndexByte(chunk, 0)
		if headerEnd < 0 {
			continue
		}
		fields := strings.Split(chunk[:headerEnd], "\x1f")
		if len(fields) < 4 {
			continue
		}
		timestamp, _ := time.Parse(time.RFC3339, fields[3])
		rest := strings.TrimLeft(chunk[headerEnd+1:], "\r\n")
		row := GitCommit{SHA: fields[0], Subject: fields[1], Author: fields[2], Timestamp: timestamp}
		if strings.HasPrefix(rest, ":") {
			row.Changes, _ = ParseGitChanges(rest)
		} else {
			row.Statuses, row.Previous, row.Copied = parseGitNameStatus(rest)
		}
		commits = append(commits, row)
	}
	if len(commits) > maxCommits {
		return commits[:maxCommits], true
	}
	return commits, capped
}

// ReadGitLog lists commit identities before collecting bounded, best-effort file details.
func ReadGitLog(ctx context.Context, execute GitExecutor, revArgs []string, input GitLogOptions) ([]GitCommit, bool, error) {
	timestamp := "%aI"
	if input.CommitterTime {
		timestamp = "%cI"
	}
	format := "--format=%x1e%H%x1f%s%x1f%an%x1f" + timestamp
	args := append([]string{"log", "--max-count=" + strconv.Itoa(input.MaxCommits+1), "--encoding=UTF-8", format, "--no-patch", "-z"}, revArgs...)
	output, capped, err := gitOutput(ctx, execute, int64(input.MaxBytes), append(args, "--")...)
	if err != nil {
		return nil, false, err
	}
	commits, truncated := parseGitLog(output, capped, input.MaxCommits)
	if len(commits) == 0 {
		return commits, truncated, nil
	}
	details := input.Details
	if details == nil {
		details = execute
	}
	timeout := input.DetailTimeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	deadline := time.Now().Add(timeout)
	if parent, ok := ctx.Deadline(); ok && parent.Before(deadline.Add(time.Second)) {
		deadline = parent.Add(-time.Second)
	}
	detailCtx, cancel := context.WithDeadline(ctx, deadline)
	defer cancel()
	limit := input.MaxBytes
	if !input.Raw {
		limit *= 2
	}
	positions := make(map[string]int, len(commits))
	for i, commit := range commits {
		commits[i].DetailsTruncated = true
		positions[commit.SHA] = i
	}
	for start := 0; start < len(commits); {
		args = []string{"log", "--no-walk=unsorted", "--root", "--encoding=UTF-8", format, "--raw", "--numstat", "-z", "--find-renames", "--ignore-submodules=none", "--no-color", "--no-ext-diff", "--no-textconv"}
		if slices.Contains(revArgs, "--first-parent") {
			args = append(args, "--first-parent")
		}
		if input.Raw {
			args = append(args, "--diff-merges=first-parent", "--no-abbrev")
		}
		if input.FindCopies {
			args = append(args, "--find-copies")
		}
		for _, commit := range commits[start:] {
			args = append(args, commit.SHA)
		}
		output, capped, err = gitOutput(detailCtx, details, int64(limit), append(args, "--")...)
		if capped || err != nil {
			if end := strings.LastIndexByte(output, 0); end >= 0 {
				output = output[:end+1]
			} else {
				output = ""
			}
		}
		rows, _ := parseGitLog(output, false, len(commits))
		next := start + 1
		for rowIndex, row := range rows {
			index, ok := positions[row.SHA]
			if !ok || index < start {
				continue
			}
			next = max(next, index+1)
			commits[index].DetailsTruncated = (capped || err != nil) && rowIndex == len(rows)-1
			if input.Raw {
				commits[index].Changes = row.Changes
			}
			commits[index].Statuses = make(map[string]FileStatus, len(row.Changes))
			commits[index].Previous = nil
			commits[index].Counts = make(map[string][2]int, len(row.Changes))
			commits[index].Binary = nil
			commits[index].Copied = nil
			for path, change := range row.Changes {
				commits[index].Statuses[path] = change.Status
				if change.PreviousPath != "" {
					if commits[index].Previous == nil {
						commits[index].Previous = make(map[string]string)
					}
					commits[index].Previous[path] = change.PreviousPath
				}
				if change.Counted {
					if change.Binary {
						if commits[index].Binary == nil {
							commits[index].Binary = make(map[string]bool)
						}
						commits[index].Binary[path] = true
					} else {
						commits[index].Counts[path] = [2]int{change.Additions, change.Deletions}
					}
				}
				if change.Code == "C" {
					if commits[index].Copied == nil {
						commits[index].Copied = make(map[string]bool)
					}
					commits[index].Copied[path] = true
				}
			}
		}
		truncated = truncated || capped || err != nil
		if err != nil || !capped {
			break
		}
		if next > start+1 {
			next--
		}
		start = next
	}
	return commits, truncated, nil
}

// ReadGitChanges collects statuses, object names and counts in one traversal.
func ReadGitChanges(ctx context.Context, execute GitExecutor, revisions []string, paths ...string) (map[string]*GitChange, bool, error) {
	args := append([]string{"diff", "--raw", "--numstat", "--find-renames", "--no-abbrev", "-z"}, revisions...)
	var env []string
	if len(paths) > 0 {
		env = []string{"GIT_LITERAL_PATHSPECS=1"}
	}
	out, capped, err := executeGitOutput(ctx, execute, env, nil, 0, append(append(args, "--"), paths...)...)
	if err != nil {
		return nil, capped, err
	}
	changes, err := ParseGitChanges(out)
	return changes, capped, err
}

// ReadGitCommitChanges reads one commit's requested paths independently of history details.
func ReadGitCommitChanges(ctx context.Context, execute GitExecutor, commit string, paths ...string) (map[string]*GitChange, bool, error) {
	out, _, err := gitOutput(ctx, execute, 0, "rev-list", "--parents", "--max-count=1", commit)
	if err != nil {
		return nil, false, err
	}
	parents := strings.Fields(out)
	if len(parents) == 0 {
		return nil, false, fmt.Errorf("commit was not found")
	}
	var before string
	if len(parents) > 1 {
		before = parents[1]
	} else {
		out, _, err = gitOutput(ctx, execute, 0, "hash-object", "-t", "tree", "--stdin")
		if err != nil {
			return nil, false, err
		}
		before = strings.TrimSpace(out)
	}
	return ReadGitChanges(ctx, execute, []string{before, commit}, paths...)
}
