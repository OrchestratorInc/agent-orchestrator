package sessionartifacts

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/domain"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// ShareLinksFile records which share link each artifact file was published to.
const ShareLinksFile = "share-links.json"

// ErrInvalidShareRecord reports a record, key or change the share record cannot hold.
var ErrInvalidShareRecord = errors.New("invalid share record")

// Who a share link opens for.
const (
	ShareAccessAnyone     = "anyone"
	ShareAccessRestricted = "restricted"
)

// ShareRecord is one file's link and the versions of it and its page files when published.
type ShareRecord struct {
	ShareID     string            `json:"shareId"`
	Fingerprint string            `json:"fingerprint,omitempty"`
	URL         string            `json:"url,omitempty"`
	Access      string            `json:"access,omitempty"`
	PageFiles   map[string]string `json:"pageFiles,omitempty"`
	// An HTML page's own SHA-256 when published, and its uploaded copy's: they differ when it was rewritten to load copied libraries.
	PageSHA256     string `json:"pageSha256,omitempty"`
	UploadedSHA256 string `json:"uploadedSha256,omitempty"`
}

type shareRecordFields ShareRecord

// UnmarshalJSON reads a record, or the bare link ID an older desktop wrote.
func (r *ShareRecord) UnmarshalJSON(data []byte) error {
	var id string
	if json.Unmarshal(data, &id) == nil {
		*r = ShareRecord{ShareID: id}
		return nil
	}
	var fields shareRecordFields
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	*r = ShareRecord(fields)
	return nil
}

// MarshalJSON writes a record holding only its link ID as that ID, as the desktop does.
func (r ShareRecord) MarshalJSON() ([]byte, error) {
	if r.Fingerprint == "" && r.URL == "" && r.Access == "" && len(r.PageFiles) == 0 && r.PageSHA256 == "" && r.UploadedSHA256 == "" {
		return json.Marshal(r.ShareID)
	}
	return json.Marshal(shareRecordFields(r))
}

func (r ShareRecord) valid() bool {
	return r.ShareID != "" && (r.URL == "" || isWebURL(r.URL)) &&
		(r.Access == "" || r.Access == ShareAccessAnyone || r.Access == ShareAccessRestricted)
}

// ShareLinkState is a link as the person's list has it now: active links only.
type ShareLinkState struct {
	ShareID string `json:"shareId"`
	URL     string `json:"url"`
	Access  string `json:"access,omitempty"`
}

// ShareLinks keeps the record of published artifact files.
type ShareLinks struct {
	path    string
	baseURL string

	mu        sync.Mutex
	loaded    bool
	size      int64
	modTime   time.Time
	records   map[string]ShareRecord
	urls      map[domain.SessionID]sessionShareLinks
	writes    uint64
	writtenAt map[string]uint64
}

// sessionShareLinks are one session's links, by artifact ID and, for records
// written before artifacts had one, by path.
type sessionShareLinks struct {
	byID   map[string]shareLink
	byPath map[string]shareLink
}

// shareLink is one recorded link: its URL and, when recorded, who it opens for.
type shareLink struct {
	url    string
	access string
}

// NewShareLinks keeps dataDir's share links; Apply serves those of one control plane.
func NewShareLinks(dataDir, controlPlaneURL string) *ShareLinks {
	return &ShareLinks{path: filepath.Join(dataDir, ShareLinksFile), baseURL: controlPlaneURL, writes: uint64(time.Now().UnixMilli()), writtenAt: map[string]uint64{}}
}

// ShareRecordKey names one file's record by its control plane, session and path.
func ShareRecordKey(baseURL, sessionID, relativePath string) string {
	return recordKey(baseURL, sessionID, relativePath)
}

// ArtifactRecordKey names one artifact's record by its control plane, session and ID.
func ArtifactRecordKey(baseURL, sessionID, artifactID string) string {
	return recordKey(baseURL, sessionID, "", artifactID)
}

func recordKey(parts ...string) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(parts)
	return string(bytes.TrimRight(b.Bytes(), "\n"))
}

func parseRecordKey(key string) ([]string, bool) {
	var parts []string
	if json.Unmarshal([]byte(key), &parts) != nil || len(parts) < 3 || len(parts) > 4 || parts[0] == "" || parts[1] == "" {
		return nil, false
	}
	if len(parts) == 4 && (parts[2] != "" || parts[3] == "") || len(parts) == 3 && parts[2] == "" {
		return nil, false
	}
	return parts, true
}

// RecordFile is the file a record key names: its artifact ID, or its path in a
// record from before files had one.
func RecordFile(key string) (artifactID, path string, ok bool) {
	parts, ok := parseRecordKey(key)
	if !ok {
		return "", "", false
	}
	if len(parts) == 4 {
		return parts[3], "", true
	}
	return "", parts[2], true
}

// Apply sets ShareURL, and ShareAccess where recorded, on each file that has a link.
func (l *ShareLinks) Apply(id domain.SessionID, files []domain.SessionArtifactFile) {
	if l == nil || l.baseURL == "" || len(files) == 0 {
		return
	}
	l.mu.Lock()
	_ = l.loadLocked()
	urls := l.urls[id]
	l.mu.Unlock()
	for i := range files {
		link, ok := urls.byID[files[i].ID]
		if !ok || files[i].ID == "" {
			link = urls.byPath[files[i].Path]
		}
		files[i].ShareURL, files[i].ShareAccess = link.url, link.access
	}
}

// Records returns every record by key, and the current write generation.
func (l *ShareLinks) Records() (map[string]ShareRecord, uint64, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.loadLocked(); err != nil {
		return nil, 0, err
	}
	return maps.Clone(l.records), l.writes, nil
}

// SessionRecords is Records for one session's files only.
func (l *ShareLinks) SessionRecords(id domain.SessionID) (map[string]ShareRecord, uint64, error) {
	records, generation, err := l.Records()
	maps.DeleteFunc(records, func(key string, _ ShareRecord) bool {
		parts, ok := parseRecordKey(key)
		return !ok || parts[1] != string(id)
	})
	return records, generation, err
}

// Set records that the file at key was published to record's link.
func (l *ShareLinks) Set(key string, record ShareRecord) error {
	return l.Replace(key, "", record)
}

// Replace is Set that also drops the record at from, in the same write.
func (l *ShareLinks) Replace(key, from string, record ShareRecord) error {
	if _, ok := parseRecordKey(key); !ok {
		return errors.Errorf("%w: not a share record key", ErrInvalidShareRecord)
	}
	if !record.valid() {
		return errors.Errorf("%w: not a share record", ErrInvalidShareRecord)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.loadLocked(); err != nil {
		return err
	}
	l.written(record.ShareID)
	if from != key {
		delete(l.records, from)
	}
	l.records[key] = record
	return l.saveLocked()
}

// SetAccess records who a link opens for now, on every record of it.
func (l *ShareLinks) SetAccess(shareID, access string) error {
	if shareID == "" || access != ShareAccessAnyone && access != ShareAccessRestricted {
		return errors.Errorf("%w: not who a link opens for", ErrInvalidShareRecord)
	}
	return l.update(shareID, func(key string, record ShareRecord) (ShareRecord, bool) {
		if record.ShareID != shareID || record.Access == access {
			return record, false
		}
		record.Access = access
		return record, true
	})
}

// Forget drops every record of a link, after it is unpublished.
func (l *ShareLinks) Forget(shareID string) error {
	if shareID == "" {
		return errors.Errorf("%w: not a share link", ErrInvalidShareRecord)
	}
	return l.update(shareID, func(key string, record ShareRecord) (ShareRecord, bool) {
		if record.ShareID != shareID {
			return record, false
		}
		delete(l.records, key)
		return record, false
	})
}

// Adopt moves the record at from to to, unless to already has one.
func (l *ShareLinks) Adopt(to, from string) error {
	if _, ok := parseRecordKey(to); !ok {
		return errors.Errorf("%w: not a share record key", ErrInvalidShareRecord)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.loadLocked(); err != nil {
		return err
	}
	record, ok := l.records[from]
	if to == from || !ok {
		return nil
	}
	if _, taken := l.records[to]; taken {
		return nil
	}
	l.records[to] = record
	delete(l.records, from)
	return l.saveLocked()
}

// Sync updates baseURL's records from active, skipping links written after generation since.
func (l *ShareLinks) Sync(baseURL string, active []ShareLinkState, since uint64) error {
	byID := make(map[string]ShareLinkState, len(active))
	for _, link := range active {
		if link.ShareID != "" && isWebURL(link.URL) {
			byID[link.ShareID] = link
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.loadLocked(); err != nil {
		return err
	}
	changed := false
	for key, record := range l.records {
		parts, ok := parseRecordKey(key)
		if !ok || parts[0] != baseURL || l.writtenAt[record.ShareID] > since {
			continue
		}
		link := byID[record.ShareID]
		if record.URL == link.URL && record.Access == link.Access {
			continue
		}
		record.URL, record.Access = link.URL, link.Access
		l.records[key] = record
		changed = true
	}
	if !changed {
		return nil
	}
	return l.saveLocked()
}

func (l *ShareLinks) update(shareID string, change func(key string, record ShareRecord) (ShareRecord, bool)) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if err := l.loadLocked(); err != nil {
		return err
	}
	l.written(shareID)
	before := len(l.records)
	changed := false
	for key, record := range l.records {
		if next, ok := change(key, record); ok {
			l.records[key] = next
			changed = true
		}
	}
	if !changed && len(l.records) == before {
		return nil
	}
	return l.saveLocked()
}

func (l *ShareLinks) written(shareID string) {
	l.writes++
	l.writtenAt[shareID] = l.writes
}

func (l *ShareLinks) loadLocked() error {
	info, err := os.Stat(l.path)
	if err == nil && l.loaded && info.Size() == l.size && info.ModTime().Equal(l.modTime) {
		return nil
	}
	var data []byte
	if err == nil {
		data, err = os.ReadFile(l.path)
	}
	l.loaded, l.size, l.modTime = false, 0, time.Time{}
	l.setRecordsLocked(map[string]ShareRecord{})
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	l.loaded, l.size, l.modTime = true, info.Size(), info.ModTime()
	l.setRecordsLocked(parseShareRecords(data))
	return nil
}

func (l *ShareLinks) saveLocked() error {
	if err := l.writeLocked(); err != nil {
		l.loaded = false
		return err
	}
	l.setRecordsLocked(l.records)
	if info, err := os.Stat(l.path); err == nil {
		l.loaded, l.size, l.modTime = true, info.Size(), info.ModTime()
	}
	return nil
}

func (l *ShareLinks) writeLocked() error {
	data, err := json.Marshal(l.records)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(l.path), 0o700); err != nil {
		return err
	}
	temporary := fmt.Sprintf("%s.%d.tmp", l.path, os.Getpid())
	if err := os.WriteFile(temporary, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(temporary, l.path); err != nil {
		_ = os.Remove(temporary)
		return err
	}
	return nil
}

func (l *ShareLinks) setRecordsLocked(records map[string]ShareRecord) {
	l.records = records
	l.urls = shareURLs(records, l.baseURL)
}

func parseShareRecords(data []byte) map[string]ShareRecord {
	var raw map[string]json.RawMessage
	if json.Unmarshal(data, &raw) != nil {
		return map[string]ShareRecord{}
	}
	records := make(map[string]ShareRecord, len(raw))
	for key, value := range raw {
		var record ShareRecord
		if json.Unmarshal(value, &record) != nil || record.ShareID == "" {
			continue
		}
		if record.URL != "" && !isWebURL(record.URL) {
			record.URL = ""
		}
		if record.Access != ShareAccessAnyone && record.Access != ShareAccessRestricted {
			record.Access = ""
		}
		records[key] = record
	}
	return records
}

func shareURLs(records map[string]ShareRecord, baseURL string) map[domain.SessionID]sessionShareLinks {
	urls := map[domain.SessionID]sessionShareLinks{}
	if baseURL == "" {
		return urls
	}
	for key, record := range records {
		parts, ok := parseRecordKey(key)
		if !ok || parts[0] != baseURL || record.URL == "" {
			continue
		}
		id := domain.SessionID(parts[1])
		links, ok := urls[id]
		if !ok {
			links = sessionShareLinks{byID: map[string]shareLink{}, byPath: map[string]shareLink{}}
			urls[id] = links
		}
		link := shareLink{url: record.URL, access: record.Access}
		if len(parts) == 4 {
			links.byID[parts[3]] = link
		} else {
			links.byPath[parts[2]] = link
		}
	}
	return urls
}

func isWebURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "https" || u.Scheme == "http") && u.Host != ""
}
