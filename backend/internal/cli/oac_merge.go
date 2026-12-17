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
	var written []oacfile.Address
	for _, t := range oacfile.Types {
		name := t.Section()
		srcSection := mappingValue(srcRoot, name)
		if name == "" || srcSection == nil || srcSection.Kind != yaml.MappingNode {
			continue
		}
		for i := 0; i+1 < len(srcSection.Content); i += 2 {
			key, value := srcSection.Content[i], srcSection.Content[i+1]
			addr := oacfile.Address{Type: t, Name: key.Value}
			if strings.HasPrefix(key.Value, "x-") || adopt != nil && addr != *adopt {
				continue
			}
			dstSection := ensureMappingKey(dstRoot, name)
			at := mappingIndex(dstSection, key.Value)
			if at >= 0 && dstSection.Content[at].Kind == yaml.AliasNode {
				// The entry gets its own copy, so the anchor and its other aliases stay as they are.
				dstSection.Content[at] = unaliasedCopy(dstSection.Content[at])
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

// unaliasedCopy is a deep copy of what alias points at, without its anchor.
func unaliasedCopy(alias *yaml.Node) *yaml.Node {
	target := alias
	for target.Kind == yaml.AliasNode && target.Alias != nil {
		target = target.Alias
	}
	out := deepCopyNode(target)
	out.Anchor = ""
	out.LineComment = alias.LineComment
	return out
}

func deepCopyNode(n *yaml.Node) *yaml.Node {
	out := *n
	out.Content = make([]*yaml.Node, len(n.Content))
	for i, child := range n.Content {
		out.Content[i] = deepCopyNode(child)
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

func replaceKeepingExtensions(old, replacement *yaml.Node) {
	var extensions []*yaml.Node
	for i := 0; i+1 < len(old.Content); i += 2 {
		if strings.HasPrefix(old.Content[i].Value, "x-") {
			extensions = append(extensions, old.Content[i], old.Content[i+1])
		}
	}
	if replacement.Kind != yaml.MappingNode {
		return
	}
	old.Content = append(append([]*yaml.Node{}, replacement.Content...), extensions...)
	old.Style = replacement.Style
}
