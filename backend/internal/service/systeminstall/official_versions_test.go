package systeminstall

import (
	"context"
	"net/http"
	"slices"
	"sync/atomic"
	"testing"
)

func TestParseOfficialVersionReadsEachVendorFormat(t *testing.T) {
	for _, tt := range []struct {
		name   string
		target Target
		body   string
		want   string
	}{
		{name: "plain text", target: TargetClaudeCode, body: "2.1.291\n", want: "2.1.291"},
		{name: "v-prefixed text", target: TargetFX, body: "v0.0.13", want: "0.0.13"},
		{name: "build metadata text", target: TargetAmp, body: "0.0.1791273659-g33d612\n", want: "0.0.1791273659-g33d612"},
		{name: "prefixed json tag", target: TargetCodex, body: `{"assets":[],"tag_name":"rust-v0.160.1"}`, want: "0.160.1"},
		{name: "json manifest", target: TargetDevin, body: `{"version":"3000.11.3","platforms":{}}`, want: "3000.11.3"},
		{name: "revisioned channel", target: TargetMuse, body: `{"channel":"muse-stable","version":"1.4.3-R5018.1"}`, want: "1.4.3-R5018.1"},
		{name: "github release", target: TargetMemcode, body: `{"tag_name":"v0.47.4"}`, want: "0.47.4"},
		{name: "goose stable release", target: TargetGoose, body: `{"version":"1.61.1","minimumMacOSVersion":"13.0.0","minimumSystemVersion":"22.0.0"}`, want: "1.61.1"},
		{name: "opencode 2 release document", target: TargetOpencodeV2, body: `{"channel":"latest","name":"cli","distribution":"npm","version":"2.1.4","metadata":{"package":"@opencode/cli"}}`, want: "2.1.4"},
		{name: "install script url", target: TargetCursor, body: `DOWNLOAD_URL="https://downloads.cursor.com/lab/2026.10.01-e373342/${OS}/${ARCH}/agent-cli-package.tar.gz"`, want: "2026.10.01-e373342"},
		{name: "signed installer url", target: TargetPerplexity, body: `'https://releases.perplexity.ai/artifacts/pplx-maven/com/perplexity/devx/perplexity/2026.12.26.1798306066+b2010ee/perplexity-2026.12.26.1798306066+b2010ee-install.sh'`, want: "2026.12.26.1798306066+b2010ee"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			source, ok := officialSourceFor(tt.target, "darwin", "arm64")
			if !ok {
				t.Fatalf("no official source for %s", tt.target)
			}
			got, err := parseOfficialVersion(source, []byte(tt.body))
			if err != nil {
				t.Fatal(err)
			}
			if got != tt.want {
				t.Fatalf("version = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestParseOfficialVersionRejectsMetadataWithoutVersion(t *testing.T) {
	source, _ := officialSourceFor(TargetKiro, "linux", "amd64")
	if _, err := parseOfficialVersion(source, []byte(`{"packages":[]}`)); err == nil {
		t.Fatal("expected an error for a manifest without a version")
	}
	source, _ = officialSourceFor(TargetGrok, "linux", "amd64")
	if _, err := parseOfficialVersion(source, []byte("<html>maintenance</html>")); err == nil {
		t.Fatal("expected an error for a non-version body")
	}
}

func TestOfficialSourceForSelectsAntigravityPlatformManifest(t *testing.T) {
	source, ok := officialSourceFor(TargetAgy, "linux", "amd64")
	if !ok || source.ref != "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json" {
		t.Fatalf("source = %+v ok=%t", source, ok)
	}
	if _, ok := officialSourceFor(TargetAgy, "windows", "amd64"); ok {
		t.Fatal("windows has no verified Antigravity manifest")
	}
	if _, ok := officialSourceFor(TargetAuggie, "darwin", "arm64"); ok {
		t.Fatal("Auggie has no verified official release source")
	}
}

// Every harness AO updates with its official installer into a release of its
// own needs the release that installer would pick, or the notice never
// offers the update.
func TestOfficialManagedRecipesHaveAReleaseSource(t *testing.T) {
	for target := range officialManagedRecipes {
		for _, goarch := range []string{"amd64", "arm64"} {
			for _, goos := range []string{"darwin", "linux"} {
				if _, ok := officialSourceFor(target, goos, goarch); !ok {
					t.Errorf("%s has no release source on %s/%s", target, goos, goarch)
				}
			}
		}
	}
}

func TestUpdateAdvisoryFallsBackToOfficialReleaseForUnownedBinary(t *testing.T) {
	s := newTestService("darwin", "npm", "brew")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{ResolvedPath: "/Users/test/.local/bin/claude", Output: "2.1.200 (Claude Code)\n"}, nil
	})
	s.claudeChatUpdateRequired = func(string) string { return "2.1.327" }
	s.ownsInstallation = func(context.Context, string, string, string, bool) (bool, error) { return false, nil }
	var packageLookup atomic.Bool
	s.managedVersion = func(context.Context, Plan) (string, error) {
		packageLookup.Store(true)
		return "9.9.9", nil
	}
	latest := "2.1.291"
	s.officialVersion = func(_ context.Context, target Target) (string, error) {
		if target != TargetClaudeCode {
			t.Fatalf("official lookup for %s", target)
		}
		return latest, nil
	}
	advisory, err := s.UpdateAdvisory(context.Background(), TargetClaudeCode, false)
	if err != nil {
		t.Fatal(err)
	}
	if advisory.Status != UpdateStatusBehindLatest || advisory.Source != officialReleaseSource || advisory.CurrentVersion != "2.1.200" || advisory.LatestVersion != "2.1.291" || advisory.ChatMinimumVersion != "" {
		t.Fatalf("advisory = %+v", advisory)
	}
	if packageLookup.Load() {
		t.Fatal("package registry was queried for a binary no package manager owns")
	}
	latest = "9.9.9"
	if advisory, err = s.UpdateAdvisory(context.Background(), TargetClaudeCode, true); err != nil || advisory.ChatMinimumVersion == "" {
		t.Fatalf("advisory with a release that runs Chat = %+v, %v", advisory, err)
	}
}

func TestUpdateAdvisoryPrefersOwningPackageOverOfficialRelease(t *testing.T) {
	s := newTestService("darwin", "npm")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
		return VerifyResult{Output: "codex-cli 1.3.0"}, nil
	})
	s.ownsInstallation = func(_ context.Context, _ string, method, _ string, _ bool) (bool, error) { return method == "npm", nil }
	s.managedVersion = fixedManagedVersion("1.3.0", nil)
	s.officialVersion = func(context.Context, Target) (string, error) {
		t.Fatal("official release queried for a package-owned binary")
		return "", nil
	}
	advisory, err := s.UpdateAdvisory(context.Background(), TargetCodex, false)
	if err != nil {
		t.Fatal(err)
	}
	if advisory.Status != UpdateStatusCurrent || advisory.Source != "npm" {
		t.Fatalf("advisory = %+v", advisory)
	}
}

func TestUpdateAdvisoryUnknownWithoutOfficialSource(t *testing.T) {
	s := newTestService("darwin")
	s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) { return VerifyResult{Output: "auggie 0.1.0"}, nil })
	s.officialVersion = func(context.Context, Target) (string, error) { return "", errNoOfficialSource }
	advisory, err := s.UpdateAdvisory(context.Background(), TargetAuggie, false)
	if err != nil {
		t.Fatal(err)
	}
	if advisory.Status != UpdateStatusUnknown || advisory.LatestVersion != "" || advisory.Reason != "unsupported_source" {
		t.Fatalf("advisory = %+v", advisory)
	}
}

func TestUpdateAdvisoryComparesOfficialPrereleaseWithLatest(t *testing.T) {
	for _, tt := range []struct {
		installed string
		want      UpdateStatus
	}{
		{installed: "2.0.0-beta.1", want: UpdateStatusBehindLatest},
		{installed: "2.1.0-beta.1", want: UpdateStatusAheadOfLatest},
	} {
		t.Run(tt.installed, func(t *testing.T) {
			s := newTestService("darwin")
			s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
				return VerifyResult{ResolvedPath: "/Users/test/.local/bin/claude", Output: "claude " + tt.installed}, nil
			})
			s.officialVersion = func(context.Context, Target) (string, error) { return "2.0.0", nil }
			advisory, err := s.UpdateAdvisory(context.Background(), TargetClaudeCode, false)
			if err != nil {
				t.Fatal(err)
			}
			if advisory.Status != tt.want || advisory.LatestVersion != "2.0.0" || advisory.Reason != "" {
				t.Fatalf("advisory = %+v", advisory)
			}
		})
	}
}

func TestUpdateAdvisoryComparesBuildSuffixedOfficialReleases(t *testing.T) {
	for _, tt := range []struct {
		name       string
		target     Target
		path       string
		output     string
		latest     string
		wantStatus UpdateStatus
		wantReason UpdateUnknownReason
	}{
		{name: "amp behind", target: TargetAmp, path: "/Users/test/.amp/bin/amp", output: "0.0.1791033893-g28ae98 (released 2026-10-03T13:24:53.000Z, 4d ago)\n", latest: "0.0.1791388870-g4d32fb", wantStatus: UpdateStatusBehindLatest},
		{name: "cursor current", target: TargetCursor, path: "/Users/test/.local/share/cursor-agent/versions/2026.10.01-e373342/cursor-agent", output: "2026.10.01-e373342\n", latest: "2026.10.01-e373342", wantStatus: UpdateStatusCurrent},
		{name: "cursor same-day rebuild", target: TargetCursor, path: "/Users/test/.local/share/cursor-agent/versions/2026.10.01-e373342/cursor-agent", output: "2026.10.01-e373342\n", latest: "2026.10.01-a1b2c3d", wantStatus: UpdateStatusUnknown, wantReason: UpdateReasonBuildUnordered},
		{name: "muse current", target: TargetMuse, path: "/Users/test/.local/bin/muse", output: "Muse Code 1.4.3 (1.4.3-R5018.1)\n", latest: "1.4.3-R5018.1", wantStatus: UpdateStatusCurrent},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newTestService("darwin")
			s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
				return VerifyResult{ResolvedPath: tt.path, Output: tt.output}, nil
			})
			s.officialVersion = func(context.Context, Target) (string, error) { return tt.latest, nil }
			advisory, err := s.UpdateAdvisory(context.Background(), tt.target, false)
			if err != nil {
				t.Fatal(err)
			}
			if advisory.Status != tt.wantStatus || advisory.Reason != tt.wantReason || advisory.Source != officialReleaseSource {
				t.Fatalf("advisory = %+v", advisory)
			}
		})
	}
}

func TestOfficialGitHubVersionReadsReleaseRedirect(t *testing.T) {
	var requests []string
	client := &http.Client{Transport: managerRoundTripFunc(func(request *http.Request) (*http.Response, error) {
		requests = append(requests, request.Method+" "+request.URL.String())
		response := managerHTTPResponse(http.StatusFound, "")
		response.Header.Set("Location", "https://github.com/getkimchi/kimchi/releases/tag/v0.47.4")
		return response, nil
	})}
	got, err := officialReleaseVersionWith(client, "darwin", "arm64")(context.Background(), TargetKimchi)
	if err != nil || got != "0.47.4" {
		t.Fatalf("version=%q err=%v", got, err)
	}
	if want := []string{"HEAD https://github.com/getkimchi/kimchi/releases/latest"}; !slices.Equal(requests, want) {
		t.Fatalf("requests = %v, want %v", requests, want)
	}
}

func TestOfficialGitHubVersionFallsBackToAPIWithoutReleaseRedirect(t *testing.T) {
	for _, tt := range []struct {
		name     string
		redirect func() *http.Response
	}{
		{name: "no releases", redirect: func() *http.Response {
			response := managerHTTPResponse(http.StatusFound, "")
			response.Header.Set("Location", "https://github.com/getkimchi/kimchi/releases")
			return response
		}},
		{name: "blocked", redirect: func() *http.Response { return managerHTTPResponse(http.StatusTooManyRequests, "") }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			client := &http.Client{Transport: managerRoundTripFunc(func(request *http.Request) (*http.Response, error) {
				if request.URL.Host == "github.com" {
					return tt.redirect(), nil
				}
				if request.URL.String() != "https://api.github.com/repos/getkimchi/kimchi/releases/latest" {
					t.Fatalf("URL = %s", request.URL)
				}
				return managerHTTPResponse(http.StatusOK, `{"tag_name":"v1.9.0"}`), nil
			})}
			got, err := officialReleaseVersionWith(client, "darwin", "arm64")(context.Background(), TargetKimchi)
			if err != nil || got != "1.9.0" {
				t.Fatalf("version=%q err=%v", got, err)
			}
		})
	}
}

// GitHub's Latest Goose release can lack the CLI archives download_cli.sh
// fetches, so Goose's version comes from the stable release it installs from.
func TestGooseVersionReadsStableReleaseNotLatest(t *testing.T) {
	var requests []string
	client := &http.Client{Transport: managerRoundTripFunc(func(request *http.Request) (*http.Response, error) {
		requests = append(requests, request.Method+" "+request.URL.String())
		return managerHTTPResponse(http.StatusOK, `{"version":"1.61.1","minimumMacOSVersion":"13.0.0"}`), nil
	})}
	got, err := officialReleaseVersionWith(client, "darwin", "arm64")(context.Background(), TargetGoose)
	if err != nil || got != "1.61.1" {
		t.Fatalf("version=%q err=%v", got, err)
	}
	if want := []string{"GET https://github.com/aaif-goose/goose/releases/download/stable/mac-update-requirements.json"}; !slices.Equal(requests, want) {
		t.Fatalf("requests = %v, want %v", requests, want)
	}
}

// opencode.ai/install refuses OpenCode 2, so OpenCode 1 never pins it, from
// GitHub's Latest release or from npm.
func TestOpencodeOneNeverPinsAnOpencodeTwoRelease(t *testing.T) {
	client := &http.Client{Transport: managerRoundTripFunc(func(request *http.Request) (*http.Response, error) {
		if request.URL.Host != "registry.npmjs.org" {
			t.Fatalf("OpenCode 1 release read from %s", request.URL)
		}
		return managerHTTPResponse(http.StatusOK, `{"latest":"2.0.0"}`), nil
	})}
	if got, err := officialReleaseVersionWith(client, "darwin", "arm64")(context.Background(), TargetOpencode); err == nil {
		t.Fatalf("version = %q, want an error for an OpenCode 2 release", got)
	}
}

// Qwen's repository also publishes SDK and desktop releases, and GitHub's
// Latest can be one of them: sdk-typescript-v0.1.23 while the CLI is at
// v0.26.1. Read as the CLI's release, it hid the update as ahead of latest.
func TestQwenAdvisoryReadsTheCLIRelease(t *testing.T) {
	for _, tt := range []struct {
		name, npmLatest string
		wantStatus      UpdateStatus
		wantLatest      string
	}{
		{name: "cli release", npmLatest: "0.26.1", wantStatus: UpdateStatusBehindLatest, wantLatest: "0.26.1"},
		{name: "preview is never offered", npmLatest: "0.26.2-preview.0", wantStatus: UpdateStatusUnknown},
	} {
		t.Run(tt.name, func(t *testing.T) {
			client := &http.Client{Transport: managerRoundTripFunc(func(request *http.Request) (*http.Response, error) {
				if request.URL.Host != "registry.npmjs.org" {
					response := managerHTTPResponse(http.StatusFound, "")
					response.Header.Set("Location", "https://github.com/QwenLM/qwen-code/releases/tag/sdk-typescript-v0.1.23")
					return response, nil
				}
				return managerHTTPResponse(http.StatusOK, `{"latest":"`+tt.npmLatest+`","preview":"0.26.2-preview.0"}`), nil
			})}
			s := newTestService("linux", "bash")
			s.verifier = harnessVerifierFunc(func(context.Context, Target) (VerifyResult, error) {
				return VerifyResult{ResolvedPath: "/Users/me/.local/bin/qwen", Output: "0.26.0"}, nil
			})
			s.ownsInstallation = func(context.Context, string, string, string, bool) (bool, error) { return false, nil }
			s.managedVersion = fixedManagedVersion("9.9.9", nil)
			s.officialVersion = officialReleaseVersionWith(client, "linux", "amd64")
			advisory, err := s.UpdateAdvisory(context.Background(), TargetQwen, false)
			if err != nil || advisory.Status != tt.wantStatus || advisory.LatestVersion != tt.wantLatest {
				t.Fatalf("advisory = %+v, %v; want %s at %q", advisory, err, tt.wantStatus, tt.wantLatest)
			}
		})
	}
}

func TestOfficialRegistrySourcesShareThePackageLookups(t *testing.T) {
	for _, tt := range []struct {
		target Target
		url    string
		body   string
		want   string
	}{
		{target: TargetAider, url: "https://pypi.org/pypi/aider-chat/json", body: `{"info":{"version":"0.86.2"}}`, want: "0.86.2"},
		{target: TargetDroid, url: "https://registry.npmjs.org/-/package/droid/dist-tags", body: `{"latest":"0.234.0","next":"0.235.0-beta.1"}`, want: "0.234.0"},
		{target: TargetOpencode, url: "https://registry.npmjs.org/-/package/opencode-ai/dist-tags", body: `{"latest":"1.19.4","latest-1":"1.1.4"}`, want: "1.19.4"},
	} {
		t.Run(string(tt.target), func(t *testing.T) {
			client := &http.Client{Transport: managerRoundTripFunc(func(request *http.Request) (*http.Response, error) {
				if request.URL.String() != tt.url {
					t.Fatalf("URL = %s, want %s", request.URL, tt.url)
				}
				return managerHTTPResponse(http.StatusOK, tt.body), nil
			})}
			got, err := officialReleaseVersionWith(client, "darwin", "arm64")(context.Background(), tt.target)
			if err != nil || got != tt.want {
				t.Fatalf("version=%q err=%v, want %q", got, err, tt.want)
			}
		})
	}
}
