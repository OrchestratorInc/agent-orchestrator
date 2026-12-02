package sqlite

import (
	"database/sql"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"

	sqlitestore "github.com/aoagents/agent-orchestrator/backend/internal/storage/sqlite/store"
)

// With foreign keys on, SQLite rejects or cascades any change that would leave
// a row pointing at a missing parent. So only a migration that turns them off
// can orphan rows, and only in the tables it writes, the tables their triggers
// write, and the tables whose foreign keys reference any of those. The check
// after an upgrade reads just those tables, and every table when a migration's
// SQL is not understood.

// foreignKeyCheckAfterMigrating returns what to check after migrate() wrote
// receipts past receiptsBefore, or false when nothing needs checking.
// triggersBefore holds the trigger SQL from before migrate() ran.
func foreignKeyCheckAfterMigrating(db *sql.DB, receiptsBefore int64, triggersBefore []string) (sqlitestore.ForeignKeyScope, bool, error) {
	all := sqlitestore.ForeignKeyScope{All: true}
	versions, err := versionsAppliedSince(db, receiptsBefore)
	if err != nil {
		return all, true, err
	}
	files, err := migrationFiles()
	if err != nil {
		return all, true, err
	}
	sources := make([]string, 0, len(versions))
	for _, version := range versions {
		name, ok := files[version]
		if !ok {
			// A receipt no shipped migration explains.
			return all, true, nil
		}
		src, err := fs.ReadFile(migrationsFS, path.Join("migrations", name))
		if err != nil {
			return all, true, err
		}
		sources = append(sources, string(src))
	}
	changed, triggers, understood := changesOfMigrations(sources)
	if !understood {
		return all, true, nil
	}
	if len(changed) == 0 {
		return sqlitestore.ForeignKeyScope{}, false, nil
	}
	return foreignKeyScopeOfChanges(db, changed, append(triggers, triggersBefore...))
}

// changesOfMigrations returns the tables written by the migrations that turn
// foreign keys off, and the triggers every migration defines: one an earlier
// migration created can fire during a later one and be gone both before and
// after this open. understood is false when an FK-off migration is not.
func changesOfMigrations(sources []string) (changed map[string]bool, triggers []string, understood bool) {
	changed = map[string]bool{}
	for _, src := range sources {
		writes := readMigrationWrites(src)
		triggers = append(triggers, writes.triggers...)
		if !writes.foreignKeysOff {
			continue
		}
		if !writes.understood {
			return nil, nil, false
		}
		for _, table := range writes.tables {
			changed[table] = true
		}
	}
	return changed, triggers, true
}

// foreignKeyScopeOfChanges returns the tables that rows changed with foreign
// keys off can leave orphaned: changed, the tables triggers on them write, and
// every table whose foreign keys reference one of those.
func foreignKeyScopeOfChanges(db *sql.DB, changed map[string]bool, triggers []string) (sqlitestore.ForeignKeyScope, bool, error) {
	all := sqlitestore.ForeignKeyScope{All: true}
	triggersAfter, err := schemaTriggers(db)
	if err != nil {
		return all, true, err
	}
	if !addTriggerWrites(changed, append(triggers, triggersAfter...)) {
		return all, true, nil
	}

	rows, err := db.Query(`SELECT m.name, f."table" FROM sqlite_master AS m, pragma_foreign_key_list(m.name) AS f
WHERE m.type = 'table'`)
	if err != nil {
		return all, true, fmt.Errorf("list foreign keys: %w", err)
	}
	defer func() { _ = rows.Close() }()
	check := map[string]bool{}
	for rows.Next() {
		var child, parent string
		if err := rows.Scan(&child, &parent); err != nil {
			return all, true, fmt.Errorf("scan foreign key: %w", err)
		}
		if changed[strings.ToLower(child)] || changed[strings.ToLower(parent)] {
			check[child] = true
		}
	}
	if err := rows.Err(); err != nil {
		return all, true, fmt.Errorf("list foreign keys: %w", err)
	}
	if len(check) == 0 {
		return sqlitestore.ForeignKeyScope{}, false, nil
	}
	tables := make([]string, 0, len(check))
	for table := range check {
		tables = append(tables, table)
	}
	sort.Strings(tables)
	return sqlitestore.ForeignKeyScope{Tables: tables}, true, nil
}

// addTriggerWrites adds the tables that triggers on changed tables write, until
// nothing new is added. It returns false when such a trigger is not understood.
func addTriggerWrites(changed map[string]bool, triggers []string) bool {
	type trigger struct {
		on     string
		writes []string
	}
	parsed := make([]trigger, 0, len(triggers))
	var unknownOn []string
	for _, src := range triggers {
		on, writes, ok := triggerWrites(src)
		if !ok {
			if on == "" {
				return false
			}
			unknownOn = append(unknownOn, on)
			continue
		}
		parsed = append(parsed, trigger{on: on, writes: writes})
	}
	for grew := true; grew; {
		grew = false
		for _, t := range parsed {
			if !changed[t.on] {
				continue
			}
			for _, table := range t.writes {
				if !changed[table] {
					changed[table], grew = true, true
				}
			}
		}
	}
	for _, on := range unknownOn {
		if changed[on] {
			return false
		}
	}
	return true
}

func versionsAppliedSince(db *sql.DB, receiptsBefore int64) ([]int64, error) {
	rows, err := db.Query(`SELECT version_id FROM goose_db_version WHERE id > ? AND is_applied = 1 ORDER BY id`, receiptsBefore)
	if err != nil {
		return nil, fmt.Errorf("list applied migrations: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var versions []int64
	for rows.Next() {
		var version int64
		if err := rows.Scan(&version); err != nil {
			return nil, fmt.Errorf("scan applied migration: %w", err)
		}
		versions = append(versions, version)
	}
	return versions, rows.Err()
}

func schemaTriggers(db *sql.DB) ([]string, error) {
	rows, err := db.Query(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL`)
	if err != nil {
		return nil, fmt.Errorf("list triggers: %w", err)
	}
	defer func() { _ = rows.Close() }()
	var triggers []string
	for rows.Next() {
		var src string
		if err := rows.Scan(&src); err != nil {
			return nil, fmt.Errorf("scan trigger: %w", err)
		}
		triggers = append(triggers, src)
	}
	return triggers, rows.Err()
}

var migrationFiles = sync.OnceValues(func() (map[int64]string, error) {
	entries, err := fs.ReadDir(migrationsFS, "migrations")
	if err != nil {
		return nil, err
	}
	files := make(map[int64]string, len(entries))
	for _, entry := range entries {
		prefix, _, _ := strings.Cut(entry.Name(), "_")
		if version, err := strconv.ParseInt(prefix, 10, 64); err == nil {
			files[version] = entry.Name()
		}
	}
	return files, nil
})

// migrationWrites is what a migration's Up SQL does that can orphan rows.
type migrationWrites struct {
	foreignKeysOff bool
	// understood is false when a statement's effect on rows is unknown.
	understood bool
	tables     []string
	// triggers holds the CREATE TRIGGER statements it defines.
	triggers []string
}

func readMigrationWrites(src string) migrationWrites {
	tokens, ok := tokenizeSQL(upSection(src))
	if !ok {
		// An unterminated quote or comment: assume the worst.
		return migrationWrites{foreignKeysOff: true}
	}
	out := migrationWrites{understood: true}
	for _, stmt := range splitStatements(tokens) {
		switch {
		case keywordAt(stmt, 0) == "PRAGMA":
			off, known := foreignKeyPragma(stmt)
			out.foreignKeysOff = out.foreignKeysOff || off
			out.understood = out.understood && known
		case isCreateTrigger(stmt):
			out.triggers = append(out.triggers, joinTokens(stmt))
		default:
			tables, ok := statementWrites(stmt)
			if !ok {
				out.understood = false
			}
			out.tables = append(out.tables, tables...)
		}
	}
	return out
}

// upSection returns a migration's SQL before its Down annotation. Like goose,
// it reads an annotation only from a whole line starting with "--", so the
// words in an inline comment do not end the Up section.
func upSection(src string) string {
	offset := 0
	for _, line := range strings.SplitAfter(src, "\n") {
		text := strings.TrimRight(line, "\r\n")
		if strings.HasPrefix(text, "--") && strings.Contains(text, "+goose") {
			annotation := strings.Replace(strings.ReplaceAll(text, "--", ""), "+goose", "", 1)
			if strings.EqualFold(strings.TrimSpace(annotation), "down") {
				return src[:offset]
			}
		}
		offset += len(line)
	}
	return src
}

type sqlToken struct {
	text string
	// word is a keyword or identifier; quoted ones are never keywords.
	word, quoted bool
}

func (t sqlToken) keyword() string {
	if !t.word || t.quoted {
		return ""
	}
	return strings.ToUpper(t.text)
}

// tokenizeSQL splits SQL into words, string literals and punctuation, dropping
// comments. ok is false for an unterminated quote or comment.
func tokenizeSQL(src string) (tokens []sqlToken, ok bool) {
	for i := 0; i < len(src); {
		c := src[i]
		switch {
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			i++
		case strings.HasPrefix(src[i:], "--"):
			end := strings.IndexByte(src[i:], '\n')
			if end < 0 {
				return tokens, true
			}
			i += end + 1
		case strings.HasPrefix(src[i:], "/*"):
			end := strings.Index(src[i+2:], "*/")
			if end < 0 {
				return nil, false
			}
			i += end + 4
		case c == '\'' || c == '"' || c == '`' || c == '[':
			closer := c
			if c == '[' {
				closer = ']'
			}
			var b strings.Builder
			j := i + 1
			for ; j < len(src); j++ {
				if src[j] != closer {
					b.WriteByte(src[j])
					continue
				}
				if closer != ']' && j+1 < len(src) && src[j+1] == closer {
					b.WriteByte(closer)
					j++
					continue
				}
				break
			}
			if j >= len(src) {
				return nil, false
			}
			tokens = append(tokens, sqlToken{text: b.String(), word: c != '\'', quoted: true})
			i = j + 1
		case isWordByte(c):
			j := i
			for j < len(src) && isWordByte(src[j]) {
				j++
			}
			tokens = append(tokens, sqlToken{text: src[i:j], word: true})
			i = j
		default:
			tokens = append(tokens, sqlToken{text: string(c)})
			i++
		}
	}
	return tokens, true
}

func isWordByte(c byte) bool {
	return c == '_' || c == '$' || c >= '0' && c <= '9' || c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= 0x80
}

// splitStatements splits tokens at semicolons outside CASE ... END and
// outside a trigger's BEGIN ... END body.
func splitStatements(tokens []sqlToken) [][]sqlToken {
	var out [][]sqlToken
	var stmt []sqlToken
	depth := 0
	for _, tok := range tokens {
		if tok.text == ";" && !tok.word && !tok.quoted && depth == 0 {
			if len(stmt) > 0 {
				out = append(out, stmt)
			}
			stmt = nil
			continue
		}
		stmt = append(stmt, tok)
		switch tok.keyword() {
		case "CASE":
			depth++
		case "BEGIN":
			if isCreateTrigger(stmt) {
				depth++
			}
		case "END":
			if depth > 0 {
				depth--
			}
		}
	}
	if len(stmt) > 0 {
		out = append(out, stmt)
	}
	return out
}

func isCreateTrigger(stmt []sqlToken) bool {
	i := 0
	if keywordAt(stmt, i) != "CREATE" {
		return false
	}
	i++
	if k := keywordAt(stmt, i); k == "TEMP" || k == "TEMPORARY" {
		i++
	}
	return keywordAt(stmt, i) == "TRIGGER"
}

func keywordAt(stmt []sqlToken, i int) string {
	if i < 0 || i >= len(stmt) {
		return ""
	}
	return stmt[i].keyword()
}

// foreignKeyPragma reads a PRAGMA statement. off is true when it can let a
// change leave an orphaned row; known is false for a foreign_keys value that
// is neither a known on nor a known off spelling.
func foreignKeyPragma(stmt []sqlToken) (off, known bool) {
	i := 1
	if i+1 < len(stmt) && stmt[i+1].text == "." && !stmt[i+1].quoted {
		i += 2
	}
	if i >= len(stmt) {
		return false, true
	}
	var value strings.Builder
	for _, tok := range stmt[i+1:] {
		if !tok.quoted && (tok.text == "=" || tok.text == "(" || tok.text == ")") {
			continue
		}
		value.WriteString(tok.text)
	}
	assigned := value.Len() > 0
	switch strings.ToLower(stmt[i].text) {
	case "foreign_keys":
		if !assigned {
			return false, true
		}
		switch strings.ToUpper(value.String()) {
		case "ON", "1", "TRUE", "YES":
			return false, true
		case "OFF", "0", "FALSE", "NO":
			return true, true
		}
		return true, false
	case "defer_foreign_keys":
		// Turning deferral off inside a transaction drops the violations it
		// counted, so a parent deleted meanwhile can commit.
		return assigned, true
	}
	return false, true
}

// statementWrites returns the tables whose rows a statement can change. ok is
// false for a statement whose effect it does not know.
func statementWrites(stmt []sqlToken) (tables []string, ok bool) {
	i := 1
	switch keywordAt(stmt, 0) {
	case "PRAGMA", "BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE", "SELECT", "ANALYZE", "REINDEX", "VACUUM":
		return nil, true
	case "CREATE":
		for k := keywordAt(stmt, i); k == "TEMP" || k == "TEMPORARY" || k == "UNIQUE" || k == "VIRTUAL"; k = keywordAt(stmt, i) {
			i++
		}
		switch keywordAt(stmt, i) {
		case "INDEX", "VIEW", "TRIGGER":
			return nil, true
		case "TABLE":
			i = skipKeywords(stmt, i+1, "IF", "NOT", "EXISTS")
			return oneName(stmt, i)
		}
	case "DROP":
		switch keywordAt(stmt, i) {
		case "INDEX", "VIEW", "TRIGGER":
			return nil, true
		case "TABLE":
			i = skipKeywords(stmt, i+1, "IF", "EXISTS")
			return oneName(stmt, i)
		}
	case "ALTER":
		if keywordAt(stmt, i) != "TABLE" {
			return nil, false
		}
		name, next, ok := readName(stmt, i+1)
		if !ok {
			return nil, false
		}
		if keywordAt(stmt, next) == "RENAME" && keywordAt(stmt, next+1) == "TO" {
			renamed, _, ok := readName(stmt, next+2)
			return []string{name, renamed}, ok
		}
		return []string{name}, true
	case "INSERT", "REPLACE":
		if keywordAt(stmt, i) == "OR" {
			i += 2
		}
		if keywordAt(stmt, i) != "INTO" {
			return nil, false
		}
		return oneName(stmt, i+1)
	case "UPDATE":
		if keywordAt(stmt, i) == "OR" {
			i += 2
		}
		return oneName(stmt, i)
	case "DELETE":
		if keywordAt(stmt, i) != "FROM" {
			return nil, false
		}
		return oneName(stmt, i+1)
	}
	return nil, false
}

// triggerWrites reads a CREATE TRIGGER statement: the table it fires on and
// the tables its body writes.
func triggerWrites(src string) (on string, writes []string, ok bool) {
	tokens, ok := tokenizeSQL(src)
	if !ok {
		return "", nil, false
	}
	stmts := splitStatements(tokens)
	if len(stmts) != 1 || !isCreateTrigger(stmts[0]) {
		return "", nil, false
	}
	stmt := stmts[0]
	body := -1
	for i, tok := range stmt {
		switch tok.keyword() {
		case "ON":
			if on == "" {
				name, _, nameOK := readName(stmt, i+1)
				if !nameOK {
					return "", nil, false
				}
				on = name
			}
		case "BEGIN":
			body = i + 1
		}
		if body >= 0 {
			break
		}
	}
	if on == "" || body < 0 || keywordAt(stmt, len(stmt)-1) != "END" {
		return on, nil, false
	}
	for _, s := range splitStatements(stmt[body : len(stmt)-1]) {
		tables, stmtOK := statementWrites(s)
		if !stmtOK {
			return on, nil, false
		}
		writes = append(writes, tables...)
	}
	return on, writes, true
}

func skipKeywords(stmt []sqlToken, i int, keywords ...string) int {
	for _, k := range keywords {
		if keywordAt(stmt, i) != k {
			return i
		}
		i++
	}
	return i
}

func oneName(stmt []sqlToken, i int) ([]string, bool) {
	name, _, ok := readName(stmt, i)
	if !ok {
		return nil, false
	}
	return []string{name}, true
}

// readName reads a table name, optionally qualified by the main schema, as
// lower case.
func readName(stmt []sqlToken, i int) (string, int, bool) {
	if i >= len(stmt) || !stmt[i].word {
		return "", i, false
	}
	name := stmt[i].text
	if i+2 < len(stmt) && stmt[i+1].text == "." && !stmt[i+1].quoted && stmt[i+2].word {
		if !strings.EqualFold(name, "main") {
			return "", i, false
		}
		name, i = stmt[i+2].text, i+2
	}
	return strings.ToLower(name), i + 1, true
}

func joinTokens(stmt []sqlToken) string {
	var b strings.Builder
	for _, tok := range stmt {
		switch {
		case tok.quoted && tok.word:
			b.WriteString(`"` + strings.ReplaceAll(tok.text, `"`, `""`) + `" `)
		case tok.quoted:
			b.WriteString(`'` + strings.ReplaceAll(tok.text, `'`, `''`) + `' `)
		default:
			b.WriteString(tok.text + " ")
		}
	}
	return b.String()
}
