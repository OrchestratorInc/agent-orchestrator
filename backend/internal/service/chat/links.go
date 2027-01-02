package chat

import (
	"context"
	"regexp"
	"slices"
	"strings"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

var bareWebURL = regexp.MustCompile("^https?://[^\\s<`]*[^\\s<`?!.,:*_~'\"\\]]")

// ConversationLink is one web page a chat's visible messages link to.
type ConversationLink struct {
	URL  string `json:"url"`
	Text string `json:"text,omitempty"`
}

// ConversationLinks lists every web link in a session's visible chat, newest
// first and once each, leaving out URLs written as code.
func (s *Service) ConversationLinks(ctx context.Context, id domain.SessionID) ([]ConversationLink, error) {
	if _, err := s.requireChatSession(ctx, id); err != nil {
		return nil, err
	}
	reader, ok := s.store.(findReader)
	if !ok {
		return nil, ErrFindUnavailable
	}
	links := []ConversationLink{}
	conversation, err := s.store.ConversationForSession(ctx, id)
	if errors.Is(err, domain.ErrNoConversation) {
		return links, nil
	}
	if err != nil {
		return nil, err
	}
	_, messages, err := reader.ConversationFindSource(ctx, conversation.ID)
	if err != nil {
		return nil, err
	}
	md := goldmark.New(goldmark.WithExtensions(extension.Table, extension.NewLinkify(extension.WithLinkifyURLRegexp(bareWebURL)))).Parser()
	at := map[string]int{}
	for _, message := range slices.Backward(messages) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !findableMessage(message) {
			continue
		}
		for _, link := range slices.Backward(messageLinks(md, message.Text)) {
			key := strings.TrimSuffix(link.URL, "/")
			index, seen := at[key]
			if !seen {
				at[key] = len(links)
				links = append(links, link)
			} else if links[index].Text == "" {
				links[index].Text = link.Text
			}
		}
	}
	return links, nil
}

func messageLinks(md parser.Parser, source string) []ConversationLink {
	if !strings.Contains(source, "://") && !strings.Contains(source, "www.") {
		return nil
	}
	input := []byte(source)
	var links []ConversationLink
	_ = ast.Walk(md.Parse(text.NewReader(input)), func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		link := ConversationLink{}
		switch n := node.(type) {
		case *ast.Link:
			link = ConversationLink{URL: string(util.URLEscape(n.Destination, true)), Text: linkLabel(n, input)}
		case *ast.AutoLink:
			link.URL = string(util.URLEscape(n.URL(input), false))
		default:
			return ast.WalkContinue, nil
		}
		if strings.HasPrefix(link.URL, "https://") || strings.HasPrefix(link.URL, "http://") {
			if strings.TrimSuffix(link.Text, "/") == strings.TrimSuffix(link.URL, "/") {
				link.Text = ""
			}
			links = append(links, link)
		}
		return ast.WalkSkipChildren, nil
	})
	return links
}

func linkLabel(link *ast.Link, input []byte) string {
	var label strings.Builder
	_ = ast.Walk(link, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		if segment, ok := node.(*ast.Text); ok && entering {
			label.WriteString(unescapeFindText(string(segment.Segment.Value(input))))
			if segment.SoftLineBreak() {
				label.WriteByte(' ')
			}
		}
		return ast.WalkContinue, nil
	})
	return strings.TrimSpace(label.String())
}
