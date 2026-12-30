package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// sessionLastUsedSQL is when a person last used the session aliased as s: the
// newer of its two activity times, or its creation when it has neither.
const sessionLastUsedSQL = `MAX(COALESCE(s.latest_interaction_at, s.latest_user_prompt_at, s.created_at),
    COALESCE(s.latest_user_prompt_at, s.latest_interaction_at, s.created_at))`

const sessionLastUsedMillisSQL = `CAST(COALESCE(strftime('%s', substr(` + sessionLastUsedSQL + `, 1, 19)), '0') AS INTEGER) * 1000`

// searchSessions ranks every matching session and returns one page of them,
// each shown at its best-matching message. One read transaction keeps the text
// it returns the text it ranked while the indexer writes.
func (s *Store) searchSessions(ctx context.Context, params domain.SessionSearchParams) ([]domain.SessionSearchHit, error) {
	facts, err := s.sessionSearchFacts(ctx)
	if err != nil {
		return nil, err
	}
	tx, err := s.searchReader().BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, errors.Errorf("begin session search: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	ranked, err := rankedSessions(ctx, tx, params, facts)
	if err != nil {
		return nil, err
	}
	offset := max(params.Offset, 0)
	if offset >= len(ranked) {
		return nil, nil
	}
	page := ranked[offset:min(offset+domain.NormalizeSessionSearchLimit(params.Limit), len(ranked))]
	ids := make([]int64, 0, len(page))
	for _, session := range page {
		ids = append(ids, session.Shown.DocID)
	}
	documents, err := sessionSearchHitsByID(ctx, tx, ids, params)
	if err != nil {
		return nil, err
	}
	hits := make([]domain.SessionSearchHit, 0, len(page))
	for _, session := range page {
		hit, found := documents[session.Shown.DocID]
		if !found {
			continue
		}
		hit.Rank = -session.Score
		hit.MatchTotal = int64(len(ranked))
		hit.NamedForQuery = session.NamedForQuery
		hits = append(hits, hit)
	}
	return hits, nil
}

func sessionSearchHitsByID(ctx context.Context, tx *sql.Tx, ids []int64, params domain.SessionSearchParams) (map[int64]domain.SessionSearchHit, error) {
	encoded, err := json.Marshal(ids)
	if err != nil {
		return nil, errors.Errorf("encode document ids: %w", err)
	}
	rows, err := tx.QueryContext(ctx, `
SELECT d.id, `+sessionSearchHitColumnsSQL+`, d.seq, COALESCE(t.title, ''), d.created_at,
       CASE WHEN ? THEN NULL ELSE t.body END, COALESCE(rv.id, '')
FROM session_search_docs d`+sessionSearchHitJoinsSQL+`
WHERE d.id IN (SELECT value FROM json_each(?))`, params.SkipSnippets, string(encoded))
	if err != nil {
		return nil, errors.Errorf("read session matches: %w", err)
	}
	defer func() { _ = rows.Close() }()
	hits := make(map[int64]domain.SessionSearchHit, len(ids))
	for rows.Next() {
		var hit domain.SessionSearchHit
		var kind string
		var createdAt int64
		var body []byte
		if err := rows.Scan(&hit.DocID, &hit.SessionID, &hit.ProjectID, &hit.Harness, &kind, &hit.MessageID,
			&hit.Seq, &hit.Title, &createdAt, &body, &hit.ReviewID); err != nil {
			return nil, errors.Errorf("scan session match: %w", err)
		}
		hit.Kind = domain.SessionSearchKind(kind)
		hit.CreatedAt = time.UnixMilli(createdAt).UTC()
		if !params.SkipSnippets {
			hit.Snippet = sessionSearchHitSnippet(hit, body, params)
		}
		hits[hit.DocID] = hit
	}
	if err := rows.Err(); err != nil {
		return nil, errors.Errorf("iterate session matches: %w", err)
	}
	return hits, nil
}

func rankedSessions(ctx context.Context, tx *sql.Tx, params domain.SessionSearchParams, facts map[string]sessionSearchFact) ([]domain.SessionSearchEvidence, error) {
	terms := sessionSearchRankTerms(params)
	ranked, err := sessionSearchEvidence(ctx, tx, params, terms)
	if err != nil {
		return nil, err
	}
	documents, average, err := sessionSearchDocumentCounts(ctx, tx)
	if err != nil {
		return nil, err
	}
	for index := range ranked {
		session := &ranked[index]
		session.Documents = max(session.Documents, documents[session.SessionID])
		known := facts[session.SessionID]
		session.LastUsed = known.lastUsed
		session.NamedForQuery = domain.SessionSearchNameHasAllTerms(known.name, terms)
		for position := range session.Terms {
			session.Terms[position].InName = domain.SessionSearchNameHasAllTerms(known.name, terms[position:position+1])
			session.Terms[position].InCorrectedName = terms[position].CorrectedIn(known.name)
		}
	}
	domain.RankSessionSearchEvidence(ranked, len(documents), average, time.Now())
	return ranked, nil
}

func sessionSearchRankTerms(params domain.SessionSearchParams) []domain.SessionSearchRankTerm {
	if len(params.RankTerms) > 0 {
		return params.RankTerms
	}
	return []domain.SessionSearchRankTerm{{Match: params.MatchQuery, Tokens: params.HighlightTerms}}
}

// sessionSearchMaskTerms is how many terms fit a document's bit mask, at two
// bits each. Terms past it still select sessions, but do not rank them.
const sessionSearchMaskTerms = 31

// sessionSearchEvidence reads, in one pass, how many of each session's
// documents hold each term. Every term, and every word as typed, is one bit.
// d.id is the document MIN(docs.raw) came from: SQLite takes bare columns from
// the row holding the minimum.
func sessionSearchEvidence(ctx context.Context, tx *sql.Tx, params domain.SessionSearchParams, terms []domain.SessionSearchRankTerm) ([]domain.SessionSearchEvidence, error) {
	scope := ""
	for _, term := range terms {
		if term.Required && len(terms) > 1 {
			scope = "(" + params.MatchQuery + ") AND "
		}
	}
	masked := terms[:min(len(terms), sessionSearchMaskTerms)]
	selects := make([]string, 0, 2*len(masked))
	args := make([]any, 0, 4*len(masked)+20)
	for index, term := range masked {
		selects = append(selects, `SELECT rowid AS id, ? AS bit, bm25(session_search_fts, 8.0, 1.0, 4.0) AS raw FROM session_search_fts WHERE session_search_fts MATCH ?`)
		args = append(args, int64(1)<<index, scope+term.Match)
		if term.Exact != "" {
			selects = append(selects, `SELECT rowid, ?, 0.0 FROM session_search_fts WHERE session_search_fts MATCH ?`)
			args = append(args, int64(1)<<(sessionSearchMaskTerms+index), scope+term.Exact)
		}
	}
	for _, term := range terms {
		if term.CorrectedMatch != "" {
			selects = append(selects, `SELECT rowid, 0, 0.0 FROM session_search_fts WHERE session_search_fts MATCH ?`)
			args = append(args, scope+"("+term.CorrectedMatch+")")
		}
	}
	if len(terms) > len(masked) {
		selects = append(selects, `SELECT rowid, 0, 0.0 FROM session_search_fts WHERE session_search_fts MATCH ?`)
		args = append(args, params.MatchQuery)
	}
	args = append(args, sessionSearchFilterArgs(params)...)
	rows, err := tx.QueryContext(ctx, `
WITH hits AS MATERIALIZED (`+strings.Join(selects, " UNION ALL ")+`),
docs AS (SELECT id, SUM(bit) AS mask, SUM(raw) AS raw FROM hits GROUP BY id)
SELECT d.session_id, d.kind, docs.mask, d.message_id <> '', d.source_key LIKE 'review:%', COUNT(*), MIN(docs.raw), d.id
FROM docs CROSS JOIN session_search_docs d ON d.id = docs.id
WHERE 1 = 1`+sessionSearchFilterSQL+`
GROUP BY 1, 2, 3, 4, 5`, args...)
	if err != nil {
		return nil, errors.Errorf("rank sessions: %w", err)
	}
	defer func() { _ = rows.Close() }()
	positions := map[string]int{}
	var found []domain.SessionSearchEvidence
	for rows.Next() {
		var id, kind string
		var mask int64
		var count, raw float64
		var match domain.SessionSearchMatch
		if err := rows.Scan(&id, &kind, &mask, &match.Anchored, &match.Review, &count, &raw, &match.DocID); err != nil {
			return nil, errors.Errorf("scan session evidence: %w", err)
		}
		position, seen := positions[id]
		if !seen {
			position = len(found)
			positions[id] = position
			found = append(found, domain.SessionSearchEvidence{SessionID: id, Terms: make([]domain.SessionSearchTermEvidence, len(terms))})
		}
		match.Kind = domain.SessionSearchKind(kind)
		match.Relevance = -raw * domain.SessionSearchKindWeights[match.Kind]
		addSessionSearchEvidence(&found[position], match, mask, count, masked, params.ExactQuery != "")
	}
	if err := rows.Err(); err != nil {
		return nil, errors.Errorf("iterate session evidence: %w", err)
	}
	return found, nil
}

func addSessionSearchEvidence(session *domain.SessionSearchEvidence, match domain.SessionSearchMatch, mask int64, count float64, terms []domain.SessionSearchRankTerm, preferExact bool) {
	held, exact := 0, 0
	for index := range terms {
		if mask&(int64(1)<<index) == 0 {
			continue
		}
		held++
		asTyped := terms[index].Exact == "" || mask&(int64(1)<<(sessionSearchMaskTerms+index)) != 0
		if asTyped {
			exact++
		}
		term := &session.Terms[index]
		switch match.Kind {
		case domain.SessionSearchKindTitle:
			term.InMetadata = true
			continue
		case domain.SessionSearchKindUser:
			term.User += count
		case domain.SessionSearchKindAssistant:
			term.Assistant += count
		default:
			term.Operational += count
		}
		if asTyped {
			term.Exact += count
		}
	}
	session.Documents += count
	session.BestDocument = math.Max(session.BestDocument, match.Relevance)
	if match.Kind == domain.SessionSearchKindUser || match.Kind == domain.SessionSearchKindAssistant {
		session.Coverage = max(session.Coverage, held)
	}
	match.Exact = !preferExact || exact == len(terms)
	if session.Shown.DocID == 0 || match.ShownBefore(session.Shown) {
		session.Shown = match
	}
}

type sessionSearchFact struct {
	name     string
	lastUsed time.Time
}

// sessionSearchFacts reads every session's given name and last use. A session
// shown by its id has no given name: an id such as agent-orchestrator-7 would
// otherwise put every unnamed session first for "orchestrator".
func (s *Store) sessionSearchFacts(ctx context.Context) (map[string]sessionSearchFact, error) {
	rows, err := s.readDB.QueryContext(ctx, `
SELECT s.id, CASE WHEN s.display_name = s.id THEN '' ELSE s.display_name END,
       `+sessionLastUsedMillisSQL+`
FROM sessions s`)
	if err != nil {
		return nil, errors.Errorf("list session facts for search: %w", err)
	}
	defer func() { _ = rows.Close() }()
	facts := map[string]sessionSearchFact{}
	for rows.Next() {
		var id string
		var fact sessionSearchFact
		var lastUsed int64
		if err := rows.Scan(&id, &fact.name, &lastUsed); err != nil {
			return nil, errors.Errorf("scan session facts for search: %w", err)
		}
		if lastUsed > 0 {
			fact.lastUsed = time.UnixMilli(lastUsed)
		}
		facts[id] = fact
	}
	if err := rows.Err(); err != nil {
		return nil, errors.Errorf("iterate session facts for search: %w", err)
	}
	return facts, nil
}

// SessionSearchGivenNames lists the names people see, for typo correction.
func (s *Store) SessionSearchGivenNames(ctx context.Context) ([]string, error) {
	facts, err := s.sessionSearchFacts(ctx)
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(facts))
	for _, fact := range facts {
		if fact.name != "" {
			names = append(names, fact.name)
		}
	}
	return names, nil
}

func sessionSearchDocumentCounts(ctx context.Context, tx *sql.Tx) (map[string]float64, float64, error) {
	rows, err := tx.QueryContext(ctx, `
SELECT session_id, SUM(doc_count) FROM session_search_sources GROUP BY session_id HAVING SUM(doc_count) > 0`)
	if err != nil {
		return nil, 0, errors.Errorf("count documents per session: %w", err)
	}
	defer func() { _ = rows.Close() }()
	documents, total := map[string]float64{}, 0.0
	for rows.Next() {
		var id string
		var count float64
		if err := rows.Scan(&id, &count); err != nil {
			return nil, 0, errors.Errorf("scan documents per session: %w", err)
		}
		documents[id] = count
		total += count
	}
	if err := rows.Err(); err != nil {
		return nil, 0, errors.Errorf("iterate documents per session: %w", err)
	}
	return documents, total / math.Max(float64(len(documents)), 1), nil
}
