// Package oacfile reads and checks an orchestrator file (orchestrator.yaml,
// apiVersion ao/v1), the "orchestrator as code" description of AO Cloud
// projects, images, computers, orchestrators and automations. It also holds
// the plan and apply types every client prints, and their text and Markdown
// renderings. It does no network I/O: the AO Cloud control plane plans and
// applies, and the ao CLI validates offline with the same rules.
package oacfile

import (
	"errors"
	"fmt"
	"sort"
	"strings"
)

// APIVersion is the only file format version this package reads.
const APIVersion = "ao/v1"

// KindSetup is the kind of an orchestrator file.
const KindSetup = "Setup"

// SetPrefix starts every managed set id: "oac:" plus metadata.name.
const SetPrefix = "oac:"

// SchemaURL is where AO Cloud serves the JSON Schema of the file.
const SchemaURL = "https://api.aoagents.dev/api/cloud/v1/oac/schema"

// FileNames are the names Discover looks for, in order.
var FileNames = []string{"orchestrator.yaml", "orchestrator.yml", "orchestrator.json"}

// MaxFileBytes is the largest file AO Cloud plans.
const MaxFileBytes = 512 << 10

// Type is a resource type.
type Type string

// Resource types.
const (
	TypeProject      Type = "project"
	TypeImage        Type = "image"
	TypeComputer     Type = "computer"
	TypeOrchestrator Type = "orchestrator"
	TypeAutomation   Type = "automation"
	TypeSecret       Type = "secret"
)

// Types lists the resource types in the order a plan creates them.
var Types = []Type{TypeProject, TypeImage, TypeComputer, TypeOrchestrator, TypeAutomation, TypeSecret}

// Section is the top-level key of the file that declares resources of type t,
// or "" for a type the file does not declare directly (secret).
func (t Type) Section() string {
	switch t {
	case TypeProject, TypeImage, TypeComputer, TypeOrchestrator, TypeAutomation:
		return string(t) + "s"
	}
	return ""
}

// Valid reports whether t is a known resource type.
func (t Type) Valid() bool {
	for _, known := range Types {
		if t == known {
			return true
		}
	}
	return false
}

// Address names one resource: <type>.<name>. A secret's name is
// <project>.<VARIABLE>.
type Address struct {
	Type Type
	Name string
}

// String renders the address as <type>.<name>.
func (a Address) String() string { return string(a.Type) + "." + a.Name }

// MarshalText renders the address as <type>.<name>.
func (a Address) MarshalText() ([]byte, error) { return []byte(a.String()), nil }

// UnmarshalText reads <type>.<name>.
func (a *Address) UnmarshalText(text []byte) error {
	parsed, err := ParseAddress(string(text))
	if err != nil {
		return err
	}
	*a = parsed
	return nil
}

// ParseAddress reads <type>.<name>, such as computer.qa-box.
func ParseAddress(s string) (Address, error) {
	typ, name, ok := strings.Cut(strings.TrimSpace(s), ".")
	if !ok || name == "" || !Type(typ).Valid() {
		return Address{}, fmt.Errorf("%q is not a resource address; use <type>.<name> with type %s", s, typeNames())
	}
	return Address{Type: Type(typ), Name: name}, nil
}

// SecretAddress is the address of a project's environment variable name.
func SecretAddress(project, variable string) Address {
	return Address{Type: TypeSecret, Name: project + "." + variable}
}

func typeNames() string {
	names := make([]string, len(Types))
	for i, t := range Types {
		names[i] = string(t)
	}
	return strings.Join(names, ", ")
}

// SetName is the managed set id of a file named name: oac:<name>.
func SetName(name string) string { return SetPrefix + name }

// Pos is a 1-based line and column in the file.
type Pos struct {
	Line   int `json:"line,omitempty"`
	Column int `json:"column,omitempty"`
}

// Severity of a problem.
const (
	SeverityError   = "error"
	SeverityWarning = "warning"
)

// Problem codes the file checks report.
const (
	CodeInvalidYAML           = "INVALID_YAML"
	CodeEmptyFile             = "EMPTY_FILE"
	CodeMultipleDocuments     = "MULTIPLE_DOCUMENTS"
	CodeUnknownField          = "UNKNOWN_FIELD"
	CodeRequiredField         = "REQUIRED_FIELD"
	CodeInvalidType           = "INVALID_TYPE"
	CodeInvalidValue          = "INVALID_VALUE"
	CodeInvalidName           = "INVALID_NAME"
	CodeDuplicateKey          = "DUPLICATE_KEY"
	CodeDuplicateItem         = "DUPLICATE_ITEM"
	CodeAPIVersion            = "API_VERSION_UNSUPPORTED"
	CodeKind                  = "KIND_UNSUPPORTED"
	CodeInvalidDuration       = "INVALID_DURATION"
	CodeInvalidSchedule       = "INVALID_SCHEDULE"
	CodeInvalidTimezone       = "INVALID_TIMEZONE"
	CodeReservedEnvName       = "RESERVED_ENV_NAME"
	CodeOwnerXorShared        = "OWNER_XOR_SHARED"
	CodeOwnerXorProject       = "OWNER_XOR_PROJECT"
	CodeReposPrivateOnly      = "REPOS_PRIVATE_ONLY"
	CodeFromUnsupported       = "FROM_UNSUPPORTED"
	CodeImageCycle            = "IMAGE_CYCLE"
	CodeImageHasNoDesktop     = "IMAGE_HAS_NO_DESKTOP"
	CodeUnknownProject        = "UNKNOWN_PROJECT"
	CodeUnknownImage          = "UNKNOWN_IMAGE"
	CodeDuplicateOrchestrator = "DUPLICATE_ORCHESTRATOR"
)

// Codes the control plane reports for a plan or an apply. They are shared
// here so every client branches on the same strings.
const (
	CodeFileInvalid           = "OAC_FILE_INVALID"
	CodeOrgMismatch           = "ORG_MISMATCH"
	CodeUnknownMember         = "UNKNOWN_MEMBER"
	CodeRepoNotGranted        = "REPO_NOT_GRANTED"
	CodeSizeUnavailable       = "SIZE_UNAVAILABLE"
	CodeComputeUnavailable    = "COMPUTE_UNAVAILABLE"
	CodeOrchestratorPrivate   = "ORCHESTRATOR_PRIVATE"
	CodeAutomationProject     = "AUTOMATION_PROJECT_UNSUPPORTED"
	CodeExistsUnmanaged       = "EXISTS_UNMANAGED"
	CodeManagedByOther        = "MANAGED_BY_OTHER"
	CodeProtected             = "PROTECTED"
	CodePlanStale             = "PLAN_STALE"
	CodePlanFileMismatch      = "PLAN_FILE_MISMATCH"
	CodePlanNotApplicable     = "PLAN_NOT_APPLICABLE"
	CodeApplyInProgress       = "APPLY_IN_PROGRESS"
	CodeOrgAdminRequired      = "ORG_ADMIN_REQUIRED"
	CodeServiceKeyForbidden   = "SERVICE_KEY_FORBIDDEN"
	CodePreconditionFailed    = "PRECONDITION_FAILED"
	CodeIdempotencyConflict   = "IDEMPOTENCY_CONFLICT"
	CodeOACDisabled           = "OAC_DISABLED"
	CodeComputersDisabled     = "COMPUTERS_DISABLED"
	CodeComputerFull          = "COMPUTER_FULL"
	CodeComputerForbidden     = "COMPUTER_FORBIDDEN"
	CodeComputerNotFound      = "COMPUTER_NOT_FOUND"
	CodeComputerBusy          = "COMPUTER_BUSY"
	CodeComputerProtected     = "COMPUTER_PROTECTED"
	CodeManagedByFile         = "MANAGED_BY_FILE"
	CodeComputerPlacementConf = "COMPUTER_PLACEMENT_CONFLICT"
)

// Problem is one thing wrong with the file or a plan.
type Problem struct {
	Severity string `json:"severity"`
	Code     string `json:"code"`
	Message  string `json:"message"`
	// Path is the dotted path of the value, such as computers.qa-box.size.
	Path string `json:"path"`
	Pos
	Hint string `json:"hint,omitempty"`
}

// Format renders the problem as file:line:column: severity: CODE: path: message.
func (p Problem) Format(file string) string {
	var b strings.Builder
	b.WriteString(file)
	if p.Line > 0 {
		fmt.Fprintf(&b, ":%d:%d", p.Line, p.Column)
	}
	fmt.Fprintf(&b, ": %s: ", p.Severity)
	if p.Code != "" {
		b.WriteString(p.Code)
		b.WriteString(": ")
	}
	if p.Path != "" {
		b.WriteString(p.Path)
		b.WriteString(": ")
	}
	b.WriteString(p.Message)
	if p.Hint != "" {
		b.WriteString(" (")
		b.WriteString(p.Hint)
		b.WriteString(")")
	}
	return b.String()
}

// Problems is a list of problems in file order.
type Problems []Problem

// Errors counts the problems that make the file invalid.
func (ps Problems) Errors() int {
	n := 0
	for _, p := range ps {
		if p.Severity == SeverityError {
			n++
		}
	}
	return n
}

// Warnings counts the rest.
func (ps Problems) Warnings() int { return len(ps) - ps.Errors() }

// Err is nil without errors, else an error listing them.
func (ps Problems) Err(file string) error {
	if ps.Errors() == 0 {
		return nil
	}
	var lines []string
	for _, p := range ps {
		if p.Severity == SeverityError {
			lines = append(lines, p.Format(file))
		}
	}
	return errors.New(strings.Join(lines, "\n"))
}

// Sort orders the problems by position, then path.
func (ps Problems) Sort() Problems {
	sort.SliceStable(ps, func(i, j int) bool {
		if ps[i].Line != ps[j].Line {
			return ps[i].Line < ps[j].Line
		}
		if ps[i].Column != ps[j].Column {
			return ps[i].Column < ps[j].Column
		}
		return ps[i].Path < ps[j].Path
	})
	return ps
}

// Metadata is the file's metadata block.
type Metadata struct {
	Name string
	Org  string
}

// Resource is one declared resource. Spec holds the declared fields only, in
// canonical form (Canonical); adopt, id and x- keys are not in it.
type Resource struct {
	Address Address
	Spec    map[string]any
	Adopt   bool
	// ID pins a project to an existing one; empty elsewhere.
	ID  string
	Pos Pos
	// Fields maps each declared field path (such as sleep.after) to where its
	// value is.
	Fields map[string]Pos
}

// File is a parsed orchestrator file.
type File struct {
	// Name names the file in messages.
	Name       string
	APIVersion string
	Kind       string
	Metadata   Metadata
	// Resources are ordered by Types, then by their order in the file.
	Resources []Resource
	pos       map[string]Pos
}

// Set is the file's managed set id, oac:<metadata.name>.
func (f *File) Set() string { return SetName(f.Metadata.Name) }

// Resource finds a declared resource by address.
func (f *File) Resource(a Address) (Resource, bool) {
	for _, r := range f.Resources {
		if r.Address == a {
			return r, true
		}
	}
	return Resource{}, false
}

// OfType returns the declared resources of one type, in file order.
func (f *File) OfType(t Type) []Resource {
	var out []Resource
	for _, r := range f.Resources {
		if r.Address.Type == t {
			out = append(out, r)
		}
	}
	return out
}

// PosOf is where the value at a dotted path (such as computers.qa-box.size)
// is, or the zero Pos.
func (f *File) PosOf(path string) Pos { return f.pos[path] }
