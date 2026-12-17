package oacfile

import (
	"fmt"
	"slices"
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
	index := make(map[Address]Resource, len(f.Resources))
	for _, r := range f.Resources {
		if _, dup := index[r.Address]; !dup {
			index[r.Address] = r
		}
	}
	for _, ref := range f.Refs() {
		if _, ok := index[ref.To]; ok {
			continue
		}
		from := index[ref.From]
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
	cycles := imageCycles(index)
	for _, r := range f.OfType(TypeImage) {
		if cycle := cycles[r.Address.Name]; cycle != "" {
			add(SeverityError, CodeImageCycle, r, "from", "images layer in a circle: %s", cycle)
		}
	}
	desktops := imageDesktops{index: index, done: map[string][2]bool{}, visiting: map[string]bool{}}
	for _, r := range f.OfType(TypeComputer) {
		desktop, set := r.Spec["desktop"].(bool)
		image, _ := r.Spec["image"].(string)
		if !set || !desktop {
			continue
		}
		if has, known := desktops.of(image); known && !has {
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

// imageParent is the file image that name layers on (from: image:<parent>).
func imageParent(index map[Address]Resource, name string) (string, bool) {
	r, ok := index[Address{Type: TypeImage, Name: name}]
	if !ok {
		return "", false
	}
	from, _ := r.Spec["from"].(string)
	return strings.CutPrefix(from, "image:")
}

// imageCycles maps each image on a circle of layers to the circle, from it
// back to it ("a -> b -> a"). Each image is followed once.
func imageCycles(index map[Address]Resource) map[string]string {
	cycles := map[string]string{}
	done := map[string]bool{}
	for addr := range index {
		if addr.Type != TypeImage || done[addr.Name] {
			continue
		}
		var path []string
		at := map[string]int{}
		name := addr.Name
		for !done[name] {
			if i, onPath := at[name]; onPath {
				circle := path[i:]
				for j, member := range circle {
					chain := append(append(slices.Clone(circle[j:]), circle[:j]...), member)
					cycles[member] = strings.Join(chain, " -> ")
				}
				break
			}
			if _, declared := index[Address{Type: TypeImage, Name: name}]; !declared {
				break
			}
			at[name] = len(path)
			path = append(path, name)
			next, layered := imageParent(index, name)
			if !layered {
				break
			}
			name = next
		}
		for _, n := range path {
			done[n] = true
		}
	}
	return cycles
}

// imageDesktops answers whether an image in the file has a desktop, itself or
// through the image it layers on, remembering each answer. known is false for
// an image the file does not declare (or one on a circle without a desktop).
type imageDesktops struct {
	index    map[Address]Resource
	done     map[string][2]bool
	visiting map[string]bool
}

func (d imageDesktops) of(name string) (has, known bool) {
	if answer, ok := d.done[name]; ok {
		return answer[0], answer[1]
	}
	r, ok := d.index[Address{Type: TypeImage, Name: name}]
	if !ok || d.visiting[name] {
		return false, false
	}
	d.visiting[name] = true
	defer delete(d.visiting, name)
	if desktop, _ := r.Spec["desktop"].(bool); desktop {
		has, known = true, true
	} else if parent, layered := imageParent(d.index, name); layered {
		has, known = d.of(parent)
	} else {
		has, known = false, true
	}
	d.done[name] = [2]bool{has, known}
	return has, known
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
