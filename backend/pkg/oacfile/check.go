package oacfile

import (
	"fmt"
	"strings"
)

// Ref is one resource naming another: a computer's image or project, an
// automation's or orchestrator's project, an image's from, a private
// orchestrator's repos entry that names a project.
type Ref struct {
	From Address
	// Path is the field, such as image or repos[1].
	Path string
	To   Address
	Pos  Pos
}

// Refs lists every reference between resources, in resource order.
func (f *File) Refs() []Ref {
	var out []Ref
	add := func(r Resource, path string, t Type, name string) {
		out = append(out, Ref{From: r.Address, Path: path, To: Address{Type: t, Name: name}, Pos: r.Fields[path]})
	}
	for _, r := range f.Resources {
		switch r.Address.Type {
		case TypeImage:
			if from, _ := r.Spec["from"].(string); strings.HasPrefix(from, "image:") {
				add(r, "from", TypeImage, strings.TrimPrefix(from, "image:"))
			}
		case TypeComputer:
			if image, ok := r.Spec["image"].(string); ok {
				add(r, "image", TypeImage, image)
			}
			if project, ok := r.Spec["project"].(string); ok {
				add(r, "project", TypeProject, project)
			}
		case TypeOrchestrator:
			if project, ok := r.Spec["project"].(string); ok {
				add(r, "project", TypeProject, project)
			}
			repos, _ := r.Spec["repos"].([]any)
			for i, item := range repos {
				if s, ok := item.(string); ok && resourceNameRE.MatchString(s) {
					add(r, fmt.Sprintf("repos[%d]", i), TypeProject, s)
				}
			}
		case TypeAutomation:
			if project, ok := r.Spec["project"].(string); ok {
				add(r, "project", TypeProject, project)
			}
		}
	}
	return out
}

// Check runs the checks that span resources of one file: image layering
// cycles, a desktop computer on an image without a desktop, two orchestrators
// for one project, and references to resources the file does not declare.
// Those are warnings: AO Cloud may already have the resource, and its plan
// says for certain.
func (f *File) Check() Problems {
	var problems Problems
	add := func(severity, code string, r Resource, path string, format string, args ...any) {
		p := Problem{Severity: severity, Code: code, Path: join(r.Address.Type.Section()+"."+r.Address.Name, path), Message: fmt.Sprintf(format, args...)}
		if at, ok := r.Fields[path]; ok && path != "" {
			p.Pos = at
		} else {
			p.Pos = r.Pos
		}
		problems = append(problems, p)
	}
	for _, ref := range f.Refs() {
		if _, ok := f.Resource(ref.To); ok {
			continue
		}
		from, _ := f.Resource(ref.From)
		code := CodeUnknownProject
		if ref.To.Type == TypeImage {
			code = CodeUnknownImage
		}
		if ref.From.Type == TypeImage {
			add(SeverityError, code, from, ref.Path, "names image %s, which this file does not declare; from: image:<name> must name an image in this file", ref.To.Name)
			continue
		}
		add(SeverityWarning, code, from, ref.Path, "names %s, which this file does not declare; AO Cloud must already have it", ref.To)
	}
	for _, r := range f.OfType(TypeImage) {
		if cycle := f.imageCycle(r.Address.Name); cycle != "" {
			add(SeverityError, CodeImageCycle, r, "from", "images layer in a circle: %s", cycle)
		}
	}
	for _, r := range f.OfType(TypeComputer) {
		desktop, set := r.Spec["desktop"].(bool)
		image, _ := r.Spec["image"].(string)
		if !set || !desktop {
			continue
		}
		if has, known := f.imageDesktop(image, map[string]bool{}); known && !has {
			add(SeverityError, CodeImageHasNoDesktop, r, "desktop", "image %s has no desktop; set desktop: true on the image", image)
		}
	}
	byProject := map[string]string{}
	for _, r := range f.OfType(TypeOrchestrator) {
		project, ok := r.Spec["project"].(string)
		if !ok {
			continue
		}
		if other, taken := byProject[project]; taken {
			add(SeverityError, CodeDuplicateOrchestrator, r, "project", "project %s already has orchestrator %s; a project has one shared orchestrator", project, other)
			continue
		}
		byProject[project] = r.Address.Name
	}
	return problems.Sort()
}

func (f *File) imageCycle(start string) string {
	seen := map[string]bool{}
	chain := []string{start}
	name := start
	for {
		r, ok := f.Resource(Address{Type: TypeImage, Name: name})
		if !ok {
			return ""
		}
		from, _ := r.Spec["from"].(string)
		next, layered := strings.CutPrefix(from, "image:")
		if !layered {
			return ""
		}
		chain = append(chain, next)
		if next == start {
			return strings.Join(chain, " -> ")
		}
		if seen[next] {
			return ""
		}
		seen[next] = true
		name = next
	}
}

// imageDesktop reports whether an image in the file has a desktop, itself or
// through the image it layers on. known is false for an image the file does
// not declare.
func (f *File) imageDesktop(name string, seen map[string]bool) (has, known bool) {
	r, ok := f.Resource(Address{Type: TypeImage, Name: name})
	if !ok || seen[name] {
		return false, false
	}
	seen[name] = true
	if desktop, _ := r.Spec["desktop"].(bool); desktop {
		return true, true
	}
	from, _ := r.Spec["from"].(string)
	if parent, layered := strings.CutPrefix(from, "image:"); layered {
		return f.imageDesktop(parent, seen)
	}
	return false, true
}

// Validate parses a file and runs Check: everything that can be checked
// without AO Cloud.
func Validate(name string, data []byte) (*File, Problems) {
	f, problems := Parse(name, data)
	if f == nil {
		return nil, problems
	}
	return f, append(problems, f.Check()...).Sort()
}
