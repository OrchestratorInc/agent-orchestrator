package domain

import (
	"math"
	"sort"
	"strings"
	"time"
	"unicode"
)

// SessionSearchRankTerm is one term of a query as session ranking weighs it.
type SessionSearchRankTerm struct {
	// Word is the plain word typed; empty for a phrase, 'exact or ^prefix term.
	Word string
	// Match is the FTS5 expression that finds the term.
	Match string
	// Exact finds the word as typed when Match also finds longer forms.
	Exact string
	// Tokens are the term's folded tokens; text holds the term when it holds them all.
	Tokens []SessionSearchHighlightTerm
	// Corrections are session-name words the typed word is one edit away from.
	Corrections []SessionSearchHighlightTerm
	// CorrectedMatch finds the sessions named with a correction; empty without any.
	CorrectedMatch string
	// Required terms must match for a document to be a candidate.
	Required bool
}

// CorrectedIn reports whether a session name holds one of the term's corrections.
func (t SessionSearchRankTerm) CorrectedIn(name string) bool {
	for _, correction := range t.Corrections {
		if SessionSearchTextHasAllTerms(name, []SessionSearchHighlightTerm{correction}) {
			return true
		}
	}
	return false
}

func (t SessionSearchRankTerm) widened() string {
	if t.CorrectedMatch == "" {
		return t.Match
	}
	return "(" + t.Match + " OR " + t.CorrectedMatch + ")"
}

// SessionSearchNameHasAllTerms reports whether a session name holds every term
// as typed. A correction does not count: the typed word may be spelled right.
func SessionSearchNameHasAllTerms(name string, terms []SessionSearchRankTerm) bool {
	searchable := false
	for _, term := range terms {
		if len(term.Tokens) == 0 {
			continue
		}
		searchable = true
		if !SessionSearchTextHasAllTerms(name, term.Tokens) {
			return false
		}
	}
	return searchable
}

const (
	sessionSearchMinTypoLength  = 5
	sessionSearchMaxCorrections = 3
)

// CorrectTypos lets a plain word that is in no session name also find the
// sessions named with a word one edit away. Only names: messages holding the
// other word are many, and rarely what was meant.
func (q SessionSearchParsedQuery) CorrectTypos(names []string) SessionSearchParsedQuery {
	terms := append([]SessionSearchRankTerm(nil), q.RankTerms...)
	corrected := false
	for index := range terms {
		term := &terms[index]
		word := FoldSessionSearchText(term.Word)
		if len(term.Tokens) != 1 || len([]rune(word)) < sessionSearchMinTypoLength ||
			strings.IndexFunc(word, func(r rune) bool { return !unicode.IsLetter(r) }) >= 0 {
			continue
		}
		term.Corrections = nameWordsOneEditFrom(word, term.Tokens, names, index == len(terms)-1)
		if len(term.Corrections) == 0 {
			continue
		}
		corrected = true
		alternatives := make([]string, 0, len(term.Corrections))
		for _, correction := range term.Corrections {
			alternatives = append(alternatives, "title : "+quoteFTS(correction.Text))
		}
		term.CorrectedMatch = strings.Join(alternatives, " OR ")
	}
	if !corrected {
		return q
	}
	q.RankTerms = terms
	q.MatchQuery = joinRankTerms(terms, q.HasOr)
	return q
}

func nameWordsOneEditFrom(word string, typed []SessionSearchHighlightTerm, names []string, unfinished bool) []SessionSearchHighlightTerm {
	counts := map[string]int{}
	for _, name := range names {
		for _, token := range snippetTokens(name) {
			text := name[token.start:token.end]
			if matchSnippetToken(text, typed) > 0 {
				return nil
			}
			candidate := FoldSessionSearchText(text)
			if oneEditApart(word, candidate) || (unfinished && oneEditFromStart(word, candidate)) {
				counts[candidate]++
			}
		}
	}
	words := make([]string, 0, len(counts))
	for candidate := range counts {
		words = append(words, candidate)
	}
	sort.Slice(words, func(i, j int) bool {
		if counts[words[i]] != counts[words[j]] {
			return counts[words[i]] > counts[words[j]]
		}
		return words[i] < words[j]
	})
	out := make([]SessionSearchHighlightTerm, 0, sessionSearchMaxCorrections)
	for _, candidate := range words[:min(len(words), sessionSearchMaxCorrections)] {
		out = append(out, SessionSearchHighlightTerm{Text: candidate})
	}
	return out
}

func oneEditFromStart(word, candidate string) bool {
	typed, full := len([]rune(word)), []rune(candidate)
	for _, length := range []int{typed, typed + 1} {
		if length < len(full) && oneEditApart(word, string(full[:length])) {
			return true
		}
	}
	return false
}

// oneEditApart reports a single inserted, missing, wrong or swapped letter
// after the first, which people rarely mistype.
func oneEditApart(left, right string) bool {
	a, b := []rune(left), []rune(right)
	if len(a) > len(b) {
		a, b = b, a
	}
	if len(a) == 0 || a[0] != b[0] || len(b)-len(a) > 1 {
		return false
	}
	at := 0
	for at < len(a) && a[at] == b[at] {
		at++
	}
	if len(a) < len(b) {
		return string(a[at:]) == string(b[at+1:])
	}
	if at == len(a) {
		return false
	}
	if string(a[at+1:]) == string(b[at+1:]) {
		return true
	}
	return at+1 < len(a) && a[at] == b[at+1] && a[at+1] == b[at] && string(a[at+2:]) == string(b[at+2:])
}

func joinRankTerms(terms []SessionSearchRankTerm, useOr bool) string {
	required, optional := make([]string, 0, len(terms)), make([]string, 0, len(terms))
	for _, term := range terms {
		if term.Required {
			required = append(required, term.widened())
		} else {
			optional = append(optional, term.widened())
		}
	}
	switch {
	case useOr:
		return strings.Join(append(required, optional...), " OR ")
	case len(optional) <= 1:
		// One word (or none) is not a ranking problem: every term is required.
		return strings.Join(append(required, optional...), " AND ")
	}
	return strings.Join(append(required, "("+strings.Join(optional, " OR ")+")"), " AND ")
}

// SessionSearchTermEvidence is how many of a session's documents hold one term.
type SessionSearchTermEvidence struct {
	User      float64
	Assistant float64
	// Operational counts tool calls, commands and paths.
	Operational float64
	// Exact counts documents holding the word as typed.
	Exact float64
	// InName and InMetadata report the session's name, and its branch or project.
	InName     bool
	InMetadata bool
	// InCorrectedName reports that only a correction of the word is in the name.
	InCorrectedName bool
}

// SessionSearchEvidence is everything session ranking weighs about one session.
type SessionSearchEvidence struct {
	SessionID string
	Terms     []SessionSearchTermEvidence
	// NamedForQuery reports that the session's name holds every term.
	NamedForQuery bool
	// BestDocument is the kind-weighted bm25 of the best document; higher is better.
	BestDocument float64
	// Coverage is the most terms any one message holds.
	Coverage int
	// Documents is how many documents the session has in the index.
	Documents float64
	// LastUsed is zero when unknown.
	LastUsed time.Time
	// Shown is the document the session's row opens at.
	Shown SessionSearchMatch
	Score float64
}

// SessionSearchMatch is one matching document of a session.
type SessionSearchMatch struct {
	DocID int64
	Kind  SessionSearchKind
	// Relevance is the kind-weighted bm25; higher is better.
	Relevance float64
	// Anchored documents open at a message.
	Anchored bool
	// Review documents are in the session's reviewer chat.
	Review bool
	// Exact documents hold every ranked word as typed.
	Exact bool
}

// ShownBefore reports whether a session's row should open at m rather than at
// other: somewhere to land, then what was said before the name, then the
// session's own transcript, where its match count and find in chat are.
func (m SessionSearchMatch) ShownBefore(other SessionSearchMatch) bool {
	title, otherTitle := m.Kind == SessionSearchKindTitle, other.Kind == SessionSearchKindTitle
	switch {
	case m.Anchored != other.Anchored:
		return m.Anchored
	case title != otherTitle:
		return otherTitle
	case m.Review != other.Review:
		return other.Review
	case m.Exact != other.Exact:
		return m.Exact
	}
	return m.Relevance > other.Relevance
}

// sessionSearchRanking was tuned on known-item queries over a real index of
// about 900 sessions, scored on queries held out from the tuning.
var sessionSearchRanking = struct {
	name, metadata, correctedName       float64
	user, assistant, operational, exact float64
	saturation, lengthDiscount          float64
	coverage, bestDocument              float64
	recency, recencyDays                float64
	size                                float64
}{
	name: 3, metadata: 1, correctedName: 0.5,
	user: 3, assistant: 1.5, operational: 0.1, exact: 0.3,
	saturation: 1.5, lengthDiscount: 0.5,
	coverage: 0.6, bestDocument: 0.5,
	recency: 0.3, recencyDays: 14,
	size: 0.1,
}

// RankSessionSearchEvidence scores sessions and sorts them best first: sessions
// named for the query, then by score, last use and id. It is BM25 over whole
// sessions, so a rare word counts more and a very long session is discounted.
func RankSessionSearchEvidence(sessions []SessionSearchEvidence, corpus int, averageDocuments float64, now time.Time) {
	weights := sessionSearchRanking
	if len(sessions) == 0 {
		return
	}
	idf := make([]float64, len(sessions[0].Terms))
	exactIDF := make([]float64, len(idf))
	total := float64(max(corpus, len(sessions)))
	for index := range idf {
		holding, exact := 0.0, 0.0
		for _, session := range sessions {
			term := session.Terms[index]
			if term.InName || term.InMetadata || term.User+term.Assistant+term.Operational > 0 {
				holding++
			}
			if term.Exact > 0 {
				exact++
			}
		}
		idf[index] = math.Log(1 + (total-holding+0.5)/(holding+0.5))
		exactIDF[index] = math.Log(1 + (total-exact+0.5)/(exact+0.5))
	}
	for index := range sessions {
		session := &sessions[index]
		length := 1.0
		if averageDocuments > 0 {
			length = 1 - weights.lengthDiscount + weights.lengthDiscount*session.Documents/averageDocuments
		}
		saturate := func(count float64) float64 {
			count /= length
			return count / (count + weights.saturation) * (weights.saturation + 1)
		}
		score := 0.0
		for position, term := range session.Terms {
			score += idf[position] * saturate(weights.user*term.User+weights.assistant*term.Assistant+weights.operational*term.Operational)
			score += exactIDF[position] * weights.exact * saturate(term.Exact)
			if term.InName {
				score += idf[position] * weights.name
			} else if term.InMetadata {
				score += idf[position] * weights.metadata
			} else if term.InCorrectedName {
				score += idf[position] * weights.correctedName
			}
		}
		if terms := len(session.Terms); terms > 1 && session.Coverage > 1 {
			score *= 1 + weights.coverage*float64(session.Coverage-1)/float64(terms-1)
		}
		score += weights.bestDocument * session.BestDocument
		if !session.LastUsed.IsZero() {
			idle := max(now.Sub(session.LastUsed).Hours()/24, 0)
			score *= 1 + weights.recency*math.Exp(-idle/weights.recencyDays)
		}
		if session.Documents > averageDocuments && averageDocuments > 0 {
			score /= 1 + weights.size*math.Log(session.Documents/averageDocuments)
		}
		session.Score = score
	}
	sort.SliceStable(sessions, func(i, j int) bool {
		left, right := sessions[i], sessions[j]
		switch {
		case left.NamedForQuery != right.NamedForQuery:
			return left.NamedForQuery
		case left.Score != right.Score:
			return left.Score > right.Score
		case !left.LastUsed.Equal(right.LastUsed):
			return left.LastUsed.After(right.LastUsed)
		}
		return left.SessionID < right.SessionID
	})
}
