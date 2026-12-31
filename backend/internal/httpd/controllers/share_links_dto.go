package controllers

// ShareLinkRecord is which share link one artifact file was published to.
type ShareLinkRecord struct {
	ShareID     string            `json:"shareId"`
	Fingerprint string            `json:"fingerprint,omitempty" description:"The file's version when published: a local file's \"<size>:<modification time in ms>\", a cloud file's SHA-256."`
	URL         string            `json:"url,omitempty" description:"The link's address while it is active."`
	Access      string            `json:"access,omitempty" enum:"anyone,restricted" description:"Who the link opens for, as last known."`
	PageFiles   map[string]string `json:"pageFiles,omitempty" description:"For an HTML page, each file it used and its version then; empty for one that was missing."`

	PageSHA256     string `json:"pageSha256,omitempty" description:"For an HTML page, its own SHA-256 when published."`
	UploadedSHA256 string `json:"uploadedSha256,omitempty" description:"For an HTML page, the SHA-256 of the copy its link was given, which may be rewritten to load copied libraries."`
}

// ShareLinksResponse is every record, by key, and the write generation to pass to sync.
type ShareLinksResponse struct {
	Records map[string]ShareLinkRecord `json:"records" description:"Keyed by the JSON array [control plane URL, session, path] or [control plane URL, session, \"\", artifact ID]."`
	// MissingFiles is set when one session's records are listed.
	MissingFiles []string `json:"missingFiles,omitempty" description:"When listing one session, the keys whose file is confirmed gone from its artifact folder."`
	Generation   uint64   `json:"generation"`
}

// SetShareLinkRequest records one file's link.
type SetShareLinkRequest struct {
	Key    string          `json:"key"`
	From   string          `json:"from,omitempty"`
	Record ShareLinkRecord `json:"record"`
}

// ShareLinkAccessRequest records who a link opens for now.
type ShareLinkAccessRequest struct {
	ShareID string `json:"shareId"`
	Access  string `json:"access" enum:"anyone,restricted"`
}

// AdoptShareLinkRequest moves the record at From to To, unless To has one.
type AdoptShareLinkRequest struct {
	To   string `json:"to"`
	From string `json:"from"`
}

// ShareLinkState is one active link in the person's list.
type ShareLinkState struct {
	ShareID string `json:"shareId"`
	URL     string `json:"url"`
	Access  string `json:"access,omitempty" enum:"anyone,restricted"`
}

// SyncShareLinksRequest brings one control plane's records up to date with the person's links.
type SyncShareLinksRequest struct {
	BaseURL string           `json:"baseUrl"`
	Links   []ShareLinkState `json:"links" description:"The person's active links; a recorded link not listed is no longer active."`
	Since   uint64           `json:"since" description:"The generation read before the list was requested: a link written after it is left as written."`
}

// RecordSnapshotShareRequest records that a snapshot was published as a link.
type RecordSnapshotShareRequest struct {
	BaseURL    string `json:"baseUrl" description:"The control plane the link is on."`
	ArtifactID string `json:"artifactId,omitempty" description:"The artifact's ID, so the record follows the file through a rename."`
	ShareID    string `json:"shareId"`
	URL        string `json:"url"`
	Access     string `json:"access,omitempty" enum:"anyone,restricted"`
	PageFiles  bool   `json:"pageFiles,omitempty" description:"The link serves the page's files: record each file's version."`
}

// ShareLinkIDParam names one share link.
type ShareLinkIDParam struct {
	ShareID string `path:"shareId" description:"The share link's ID."`
}
