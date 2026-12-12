package domain

import "testing"

func TestTransferRepoKey(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"git@github.com:Acme/Web.git", "github.com/acme/web"},
		{"ssh://git@ssh.github.com:443/Acme/Web.git", "github.com/acme/web"},
		{"ssh://git@git.example:2222/team/repo.git", "ssh://git@git.example:2222/team/repo.git"},
		{"https://github.com/acme/web", "github.com/acme/web"},
		{"https://github.com/acme/web/", "github.com/acme/web"},
		{"https://git.example:443/team/repo.git", "git.example/team/repo"},
		{"https://git.example/team/repo@v2.git", "git.example/team/repo@v2"},
		{"https://gitlab.example.com/Group/Sub/Web.git", "gitlab.example.com/Group/Sub/Web"},
		{"https://me:ghp_secret@github.com/acme/web.git?token=ghp_secret#x", "github.com/acme/web"},
		{"https://me:ghp_secret@host/one-part?token=ghp_secret", "https://host/one-part"},
		{"/srv/git/web.git/", "/srv/git/web.git"},
		{"", ""},
	} {
		if got := TransferRepoKey(tc.in); got != tc.want {
			t.Errorf("TransferRepoKey(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestCloneURLDropsSecrets(t *testing.T) {
	if raw := "https://user:part/other@github.com/acme/web"; CloneURL(raw) != "" || TransferRepoKey(raw) != "" {
		t.Fatal("ambiguous userinfo must be omitted")
	}
	for _, tc := range []struct{ in, want string }{
		{"https://me:secret@github.com/acme/web.git", "https://github.com/acme/web.git"},
		{"https://secret@github.com:8443/acme/web.git?token=secret#secret", "https://github.com:8443/acme/web.git"},
		{"https://me:p%secret@github.com/acme/web", "https://github.com/acme/web"},
		{"https://a@b:secret@github.com/acme/web", "https://github.com/acme/web"},
		{"ssh://git:secret@github.com/acme/web.git", "ssh://git@github.com/acme/web.git"},
		{"git@github.com:acme/web.git", "git@github.com:acme/web.git"},
		{"https://github.com/@acme/web", "https://github.com/@acme/web"},
		{"file:///srv/git/web.git", "file:///srv/git/web.git"},
		{"/srv/git/web.git", "/srv/git/web.git"},
		{"", ""},
	} {
		if got := CloneURL(tc.in); got != tc.want {
			t.Errorf("CloneURL(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
