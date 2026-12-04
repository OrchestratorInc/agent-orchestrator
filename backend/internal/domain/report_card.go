package domain

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
	"unicode/utf8"
)

// Limits on a report card, so it stays a glanceable set of answer buttons.
const (
	MaxReportCardQuestionCharacters = 300
	MaxReportCardOptions            = 6
	MaxReportCardOptionCharacters   = 80
	MaxReportCardLinks              = 5
)

// ReportCard is the optional question a turn-end report puts to the user: the
// question, the answers it offers as buttons, the one the worker recommends and
// why, and links worth opening first. It is shown in the worker's chat; it is
// not persisted with the report.
type ReportCard struct {
	Question    string
	Options     []string
	Recommended string
	Reason      string
	Links       []string
}

// IsZero reports whether no card field is set.
func (c ReportCard) IsZero() bool {
	return strings.TrimSpace(c.Question) == "" && len(c.Options) == 0 && strings.TrimSpace(c.Recommended) == "" &&
		strings.TrimSpace(c.Reason) == "" && len(c.Links) == 0
}

// WeakCardError is a card the worker should strengthen before AO shows it.
// Reason says what is missing and how to fix it.
type WeakCardError struct{ Reason string }

func (e *WeakCardError) Error() string { return "weak report card: " + e.Reason }

// ErrInvalidReportCard reports a card that breaks the size or shape limits.
var ErrInvalidReportCard = errors.New("invalid report card")

// Validate checks the hard limits. A card that passes can still be weak.
func (c ReportCard) Validate() error {
	if utf8.RuneCountInString(c.Question) > MaxReportCardQuestionCharacters ||
		utf8.RuneCountInString(c.Reason) > MaxReportTextCharacters ||
		len(c.Options) > MaxReportCardOptions || len(c.Links) > MaxReportCardLinks {
		return ErrInvalidReportCard
	}
	for _, option := range c.Options {
		if utf8.RuneCountInString(option) > MaxReportCardOptionCharacters {
			return ErrInvalidReportCard
		}
	}
	for _, link := range c.Links {
		u, err := url.Parse(strings.TrimSpace(link))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return ErrInvalidReportCard
		}
	}
	return nil
}

// UsableOptions returns the non-blank, de-duplicated option labels in order.
func (c ReportCard) UsableOptions() []string {
	seen := map[string]bool{}
	var out []string
	for _, option := range c.Options {
		label := strings.TrimSpace(option)
		key := strings.ToLower(label)
		if label == "" || seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, label)
	}
	return out
}

// Weakness returns why the card is too weak to show, with how to fix it, or ""
// when it is fine.
func (c ReportCard) Weakness() string {
	question := strings.TrimSpace(c.Question)
	options := c.UsableOptions()
	recommended := strings.TrimSpace(c.Recommended)
	if question == "" {
		if len(options) > 0 || recommended != "" || strings.TrimSpace(c.Reason) != "" {
			return "The card has options, a recommendation or a reason but no question. Add --question with what the user must decide, or drop the other card flags."
		}
		return ""
	}
	if len(options) < 2 && strings.TrimSpace(c.Reason) == "" {
		return fmt.Sprintf("The question has %d usable answer option(s) and no reason, so the user cannot answer it with a click. Add at least two distinct --option choices, or add --reason saying why you ask and what kind of answer you need.", len(options))
	}
	if recommended != "" {
		found := false
		for _, option := range options {
			if strings.EqualFold(option, recommended) {
				found = true
			}
		}
		if !found {
			return "--recommend must repeat the label of one of the --option choices exactly. Fix the label or add the option."
		}
	}
	return ""
}

// Sanitized returns the card trimmed for display: usable options only, and a
// recommendation only when it names one of them.
func (c ReportCard) Sanitized() ReportCard {
	out := ReportCard{Question: strings.TrimSpace(c.Question), Options: c.UsableOptions(), Reason: strings.TrimSpace(c.Reason)}
	for _, option := range out.Options {
		if strings.EqualFold(option, strings.TrimSpace(c.Recommended)) {
			out.Recommended = option
		}
	}
	for _, link := range c.Links {
		if link = strings.TrimSpace(link); link != "" {
			out.Links = append(out.Links, link)
		}
	}
	return out
}
