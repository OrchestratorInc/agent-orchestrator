package cli

import (
	"bytes"
	"errors"
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"

	"github.com/aoagents/agent-orchestrator/backend/pkg/oacfile"
)

func mergeOACFile(existing, exported []byte, adopt *oacfile.Address) ([]byte, []oacfile.Address, error) {
	var dst, src yaml.Node
	if err := yaml.Unmarshal(existing, &dst); err != nil {
		return nil, nil, fmt.Errorf("read the orchestrator file: %w", err)
	}
	if err := yaml.Unmarshal(exported, &src); err != nil {
		return nil, nil, fmt.Errorf("read the file AO Cloud exported: %w", err)
	}
	srcRoot := documentRoot(&src)
	if srcRoot == nil || srcRoot.Kind != yaml.MappingNode {
		return nil, nil, errors.New("AO Cloud exported an empty file")
	}
	dstRoot := documentRoot(&dst)
	if dstRoot == nil {
		if err := yaml.Unmarshal(exported, &dst); err != nil {
			return nil, nil, err
		}
		dstRoot = documentRoot(&dst)
		for _, t := range oacfile.Types {
			if section := mappingValue(dstRoot, t.Section()); section != nil && t.Section() != "" {
				section.Content = nil
			}
		}
	}
	if dstRoot.Kind != yaml.MappingNode {
		return nil, nil, errors.New("the orchestrator file is not a mapping; fix it with `ao validate` first")
	}
	// A node another entry reaches through an alias is never edited in place:
	// the edit would change that entry too, or leave its alias without an anchor.
	shared := aliasedNodes(dstRoot)
	var written []oacfile.Address
	for _, t := range oacfile.Types {
		name := t.Section()
		srcSection := mappingValue(srcRoot, name)
		if name == "" || srcSection == nil || srcSection.Kind != yaml.MappingNode {
			continue
		}
		for i := 0; i+1 < len(srcSection.Content); i += 2 {
			key, value := srcSection.Content[i], resolvedCopy(srcSection.Content[i+1])
			addr := oacfile.Address{Type: t, Name: key.Value}
			if strings.HasPrefix(key.Value, "x-") || adopt != nil && addr != *adopt {
				continue
			}
			if section := mappingValue(dstRoot, name); section != nil && shared[section] {
				return nil, nil, sharedAnchorError(name, section)
			}
			dstSection := ensureMappingKey(dstRoot, name)
			at := mappingIndex(dstSection, key.Value)
			if at >= 0 && dstSection.Content[at].Kind == yaml.AliasNode {
				// The entry gets its own copy, so the anchor and its other aliases stay as they are.
				dstSection.Content[at] = unaliasedCopy(dstSection.Content[at])
			}
			if at >= 0 {
				if node := sharedNode(dstSection.Content[at], shared); node != nil {
					return nil, nil, sharedAnchorError(name+"."+key.Value, node)
				}
			}
			switch {
			case at >= 0 && dstSection.Content[at].Kind == yaml.MappingNode:
				if adopt != nil {
					setMappingScalar(dstSection.Content[at], "adopt", "true", "!!bool")
				} else {
					replaceKeepingExtensions(dstSection.Content[at], value)
				}
			case at >= 0:
				if adopt != nil {
					setMappingScalar(value, "adopt", "true", "!!bool")
				}
				dstSection.Content[at] = value
			default:
				if adopt != nil {
					setMappingScalar(value, "adopt", "true", "!!bool")
				}
				dstSection.Content = append(dstSection.Content, key, value)
			}
			written = append(written, addr)
		}
	}
	var b bytes.Buffer
	enc := yaml.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(&dst); err != nil {
		return nil, nil, err
	}
	if err := enc.Close(); err != nil {
		return nil, nil, err
	}
	return b.Bytes(), written, nil
}

func documentRoot(doc *yaml.Node) *yaml.Node {
	if doc.Kind == yaml.DocumentNode {
		if len(doc.Content) == 0 {
			return nil
		}
		return doc.Content[0]
	}
	if doc.Kind == 0 {
		return nil
	}
	return doc
}

func mappingValue(m *yaml.Node, key string) *yaml.Node {
	if m == nil || m.Kind != yaml.MappingNode {
		return nil
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return m.Content[i+1]
		}
	}
	return nil
}

// mappingIndex is the index of key's value in m's content, or -1.
func mappingIndex(m *yaml.Node, key string) int {
	if m == nil || m.Kind != yaml.MappingNode {
		return -1
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			return i + 1
		}
	}
	return -1
}

// aliasedNodes is every node an alias in the document points at.
func aliasedNodes(root *yaml.Node) map[*yaml.Node]bool {
	shared := map[*yaml.Node]bool{}
	var walk func(*yaml.Node)
	walk = func(n *yaml.Node) {
		if n == nil {
			return
		}
		if n.Kind == yaml.AliasNode && n.Alias != nil {
			shared[n.Alias] = true
		}
		for _, child := range n.Content {
			walk(child)
		}
	}
	walk(root)
	return shared
}

// sharedNode is the first node at or under n that an alias points at.
func sharedNode(n *yaml.Node, shared map[*yaml.Node]bool) *yaml.Node {
	if shared[n] {
		return n
	}
	for _, child := range n.Content {
		if found := sharedNode(child, shared); found != nil {
			return found
		}
	}
	return nil
}

func sharedAnchorError(path string, node *yaml.Node) error {
	return exitError{code: exitNeedsInput, err: fmt.Errorf("%s uses the YAML anchor &%s, which other entries reach through an alias (*%s); editing it would change them too. Copy what the aliases share into each entry, then run the command again", path, node.Anchor, node.Anchor)}
}

// unaliasedCopy is a deep copy of what alias points at, without anchors.
func unaliasedCopy(alias *yaml.Node) *yaml.Node {
	target := alias
	for target.Kind == yaml.AliasNode && target.Alias != nil {
		target = target.Alias
	}
	out := deepCopyNode(target)
	out.LineComment = alias.LineComment
	return out
}

// deepCopyNode copies n and everything under it, without anchors: the copy
// never redefines an anchor the original keeps. Aliases in it still point at
// the original's anchors.
func deepCopyNode(n *yaml.Node) *yaml.Node {
	out := *n
	out.Anchor = ""
	out.Content = make([]*yaml.Node, len(n.Content))
	for i, child := range n.Content {
		out.Content[i] = deepCopyNode(child)
	}
	return &out
}

// resolvedCopy copies n with every alias under it replaced by what it names,
// so the copy can move into another document.
func resolvedCopy(n *yaml.Node) *yaml.Node {
	target := n
	for target.Kind == yaml.AliasNode && target.Alias != nil {
		target = target.Alias
	}
	out := *target
	out.Anchor = ""
	out.LineComment = n.LineComment
	out.Content = make([]*yaml.Node, len(target.Content))
	for i, child := range target.Content {
		out.Content[i] = resolvedCopy(child)
	}
	return &out
}

func ensureMappingKey(m *yaml.Node, key string) *yaml.Node {
	value := mappingValue(m, key)
	if value == nil {
		value = &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
		m.Content = append(m.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, value)
	}
	if value.Kind == yaml.AliasNode && unaliasedCopy(value).Kind == yaml.MappingNode {
		*value = *unaliasedCopy(value)
	}
	if value.Kind != yaml.MappingNode {
		*value = yaml.Node{Kind: yaml.MappingNode, Tag: "!!map", HeadComment: value.HeadComment, LineComment: value.LineComment, FootComment: value.FootComment}
	}
	value.Style &^= yaml.FlowStyle
	return value
}

func setMappingScalar(m *yaml.Node, key, value, tag string) {
	if m.Kind != yaml.MappingNode {
		return
	}
	scalar := &yaml.Node{Kind: yaml.ScalarNode, Tag: tag, Value: value}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value == key {
			scalar.LineComment = m.Content[i+1].LineComment
			m.Content[i+1] = scalar
			return
		}
	}
	m.Content = append(m.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: key}, scalar)
}

// replaceKeepingExtensions gives old the replacement's fields and values while
// keeping what only the file has: its comments and its extension (x-) keys, at
// any depth. An extension key in both keeps the file's value.
func replaceKeepingExtensions(old, replacement *yaml.Node) {
	if old.Kind != yaml.MappingNode || replacement.Kind != yaml.MappingNode {
		return
	}
	content := make([]*yaml.Node, 0, len(replacement.Content))
	taken := map[string]bool{}
	for i := 0; i+1 < len(replacement.Content); i += 2 {
		key, value := replacement.Content[i], replacement.Content[i+1]
		if taken[key.Value] {
			continue
		}
		taken[key.Value] = true
		at := mappingIndex(old, key.Value)
		switch {
		case at < 0:
			content = append(content, key, value)
		case strings.HasPrefix(key.Value, "x-"):
			content = append(content, old.Content[at-1], old.Content[at])
		case old.Content[at].Kind == yaml.MappingNode && value.Kind == yaml.MappingNode:
			replaceKeepingExtensions(old.Content[at], value)
			content = append(content, old.Content[at-1], old.Content[at])
		default:
			keepComments(value, old.Content[at])
			content = append(content, old.Content[at-1], value)
		}
	}
	for i := 0; i+1 < len(old.Content); i += 2 {
		if key := old.Content[i]; strings.HasPrefix(key.Value, "x-") && !taken[key.Value] {
			taken[key.Value] = true
			content = append(content, key, old.Content[i+1])
		}
	}
	old.Content = content
	old.Style = replacement.Style
}

func keepComments(to, from *yaml.Node) {
	if to.HeadComment == "" {
		to.HeadComment = from.HeadComment
	}
	if to.LineComment == "" {
		to.LineComment = from.LineComment
	}
	if to.FootComment == "" {
		to.FootComment = from.FootComment
	}
}
