package controllers

// ArtifactSnapshotParam names one prepared snapshot of a session's artifact.
type ArtifactSnapshotParam struct {
	SnapshotID string `path:"snapshotId" description:"The snapshot's ID, from prepareArtifactSnapshot."`
}

// PrepareArtifactSnapshotRequest names the artifact file to prepare.
type PrepareArtifactSnapshotRequest struct {
	Path string `json:"path" description:"The file's path in the session's artifact directory, slash-separated."`
}

// ArtifactSnapshotFile is one file an HTML page uses, prepared beside it.
type ArtifactSnapshotFile struct {
	Path         string `json:"path" description:"Where the page's link serves it, relative to its root."`
	ArtifactPath string `json:"artifactPath" description:"Its path in the session's artifact directory."`
	Size         int64  `json:"size"`
	SHA256       string `json:"sha256"`
}

// ArtifactSnapshotSkip is a file the page uses that was left out.
type ArtifactSnapshotSkip struct {
	Reference string `json:"reference" description:"The reference as the page writes it."`
	Reason    string `json:"reason" enum:"outside,unservable,missing,limit,svg_use,video,script_path" description:"Why it was left out."`
}

// ArtifactSnapshotPart is one part's upload state.
type ArtifactSnapshotPart struct {
	PartNumber int    `json:"partNumber"`
	State      string `json:"state" enum:"pending,sending,done,failed"`
	ETag       string `json:"etag,omitempty" description:"The ETag storage returned, once done."`
	Error      string `json:"error,omitempty" description:"Why the part failed."`
}

// ArtifactSnapshotUpload is one file's parts, once their hashes were taken.
type ArtifactSnapshotUpload struct {
	File     string                 `json:"file" description:"Empty for the published file, else a page file's path."`
	PartSize int64                  `json:"partSize"`
	Parts    []ArtifactSnapshotPart `json:"parts"`
}

// ArtifactSnapshot is a prepared copy of one artifact file, and of the files
// an HTML page uses, ready to publish.
type ArtifactSnapshot struct {
	ID          string                   `json:"id"`
	Path        string                   `json:"path" description:"The file's path in the session's artifact directory once its symlinks are followed."`
	Name        string                   `json:"name"`
	Size        int64                    `json:"size"`
	SHA256      string                   `json:"sha256"`
	Fingerprint string                   `json:"fingerprint" description:"The file's size and modification time when it was copied, as the desktop's share flow names a version."`
	Files       []ArtifactSnapshotFile   `json:"files" description:"For an HTML page, the files it uses that go beside it."`
	Skipped     []ArtifactSnapshotSkip   `json:"skipped" description:"For an HTML page, the files it uses that were left out."`
	SentBytes   int64                    `json:"sentBytes"`
	TotalBytes  int64                    `json:"totalBytes"`
	Uploads     []ArtifactSnapshotUpload `json:"uploads"`
}

// ArtifactSnapshotResponse wraps one snapshot.
type ArtifactSnapshotResponse struct {
	Snapshot ArtifactSnapshot `json:"snapshot"`
}

// ArtifactSnapshotPartHashesRequest asks for one file's part hashes.
type ArtifactSnapshotPartHashesRequest struct {
	File     string `json:"file,omitempty" description:"Empty for the published file, else a page file's path."`
	PartSize int64  `json:"partSize" description:"The part size the upload was started with."`
}

// ArtifactSnapshotPartHash is one part's SHA-256.
type ArtifactSnapshotPartHash struct {
	PartNumber int    `json:"partNumber"`
	SHA256     string `json:"sha256"`
}

// ArtifactSnapshotPartHashesResponse lists one file's part hashes, in order.
type ArtifactSnapshotPartHashesResponse struct {
	Parts []ArtifactSnapshotPartHash `json:"parts"`
}

// ArtifactSnapshotPresignedPart is where to send one part.
type ArtifactSnapshotPresignedPart struct {
	PartNumber int               `json:"partNumber"`
	Method     string            `json:"method" description:"PUT."`
	URL        string            `json:"url" description:"An https storage URL that signs this part's length and SHA-256."`
	Headers    map[string]string `json:"headers"`
	Size       int64             `json:"size"`
}

// UploadArtifactSnapshotRequest starts sending parts of one file.
type UploadArtifactSnapshotRequest struct {
	File  string                          `json:"file,omitempty" description:"Empty for the published file, else a page file's path."`
	Parts []ArtifactSnapshotPresignedPart `json:"parts"`
}
