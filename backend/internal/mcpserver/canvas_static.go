package mcpserver

import (
	"bytes"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// staticFramePage is a frame's page as the canvas draws it: the canvas shows
// frames as static HTML and CSS in the app's own page (no iframe, nothing
// that runs), so the agent's screenshot drops what the canvas drops too:
// scripts, embedded documents and event handler attributes. A page that
// does not parse, or has nothing to drop, is returned unchanged.
func staticFramePage(page string) string {
	doc, err := html.Parse(strings.NewReader(page))
	if err != nil {
		return page
	}
	changed := false
	var strip func(*html.Node)
	strip = func(n *html.Node) {
		for child := n.FirstChild; child != nil; {
			next := child.NextSibling
			if child.Type == html.ElementNode && staticDropped(child.DataAtom) {
				n.RemoveChild(child)
				changed = true
			} else {
				if child.Type == html.ElementNode {
					attrs := child.Attr[:0]
					for _, attr := range child.Attr {
						name := strings.ToLower(attr.Key)
						if strings.HasPrefix(name, "on") || name == "srcdoc" || strings.HasPrefix(strings.TrimSpace(strings.ToLower(attr.Val)), "javascript:") {
							continue
						}
						attrs = append(attrs, attr)
					}
					changed = changed || len(attrs) != len(child.Attr)
					child.Attr = attrs
				}
				strip(child)
			}
			child = next
		}
	}
	strip(doc)
	if !changed {
		return page
	}
	var out bytes.Buffer
	if err := html.Render(&out, doc); err != nil {
		return page
	}
	return out.String()
}

func staticDropped(tag atom.Atom) bool {
	switch tag {
	case atom.Script, atom.Noscript, atom.Iframe, atom.Frame, atom.Frameset, atom.Object, atom.Embed, atom.Applet, atom.Base:
		return true
	}
	return false
}
